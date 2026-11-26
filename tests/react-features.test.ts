import { Context } from 'cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createApplication } from '@/stores/react/application'
import { createFeaturePlatform, FeatureService } from '@/feature-service'
import type { FeatureDefinition, FeatureMarkdownBlock, MessageScope } from '@ftai/plugin-sdk/features'
import { logger } from '@/lib/logger'
import { applicationFixture } from './helpers/react-application'
import { foundationBrowser, flushFoundation } from './helpers/foundation-browser'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })
const Component = () => null
const feature = (id: string): FeatureDefinition => ({ id, name: () => id, description: () => id })
const block = (lang: string): FeatureMarkdownBlock => ({ lang, component: Component, parse: s => s })

it('稳定快照、前缀、撞名取舍与迟到撤销按代际隔离', () => {
 const registry = createFeatureRegistry(), initial = registry.store.getState()
 expect(registry.store.getState()).toBe(initial)
 const original = {...feature('same'),commands:[{id:'open',label:()=>'',run:vi.fn()}],markdownBlocks:[block('card')]}
 const first = registry.register(original,'owner')
 const rejected = registry.register(original,'other')
 const third = registry.register({...feature('other'),markdownBlocks:[block('card'),block('unique')]})
 expect(registry.store.getState().commands.map(c=>c.key)).toEqual(['feature:same:open'])
 expect([...registry.store.getState().markdown.keys()]).toEqual(['card','unique'])
 first();first();rejected()
 expect([...registry.store.getState().markdown.keys()]).toEqual(['unique'])
 const replacement = registry.register(original)
 const serial = registry.store.getState().registrations.at(-1)!.serial
 first()
 expect(registry.store.getState().registrations.at(-1)!.serial).toBe(serial)
 third();replacement();registry.dispose()
 const dead=registry.store.getState();registry.register(feature('late'))();registry.invalidate();expect(registry.store.getState()).toBe(dead)
})

it('拒绝可混淆的 id，代码块与命令的局部冲突不影响其余注册', () => {
 const registry = createFeatureRegistry()
 registry.register(feature('a:b'))
 registry.register({...feature('a'),commands:[{id:'open',label:()=>'',run(){}},{id:'open',label:()=>'',run(){}},{id:'x:y',label:()=>'',run(){}}],markdownBlocks:[block('card'),block('card')]})
 expect(registry.store.getState().registrations).toHaveLength(1)
 expect(registry.store.getState().commands).toHaveLength(1)
 expect(registry.store.getState().markdown.size).toBe(1)
 expect(logger.error).toHaveBeenCalledTimes(4)
 registry.dispose()
})

it('真实 Cordis 调用方持有注册和私有文案，撤销后不再订阅下一轮语言', async () => {
 const root = new Context(), platform = createFeaturePlatform()
 new FeatureService(root, platform)
 let first!: MessageScope, remove!:()=>void
 const plugin = root.plugin({name:'first',inject:['ftaiFeatures'],apply(ctx){first=ctx.ftaiFeatures.createMessageScope({'zh-CN':{name:'甲'},'en-US':{name:'First'}});remove=ctx.ftaiFeatures.register(feature('first'))}})
 await plugin
 let updates=0;first.subscribe(()=>updates++)
 platform.messages.apply('en-US');expect(first.t('name')).toBe('First')
 expect(first.t('common.close')).toBe('common.close')
 expect(platform.registry.store.getState().registrations[0]?.owner).toBe('first')
 await plugin.dispose();remove()
 const previous=updates
 platform.messages.apply('zh-CN');expect(updates).toBe(previous)
 expect(first.t('name')).toBe('First')
 expect(platform.registry.store.getState().registrations).toEqual([])
 platform.dispose();await root.fiber.dispose()
})

it('插件文案作用域互不读取，连续重启十轮只保留当前一代', async () => {
 const root=new Context(), platform=createFeaturePlatform();new FeatureService(root,platform)
 const scopes:MessageScope[]=[]
 const plugin=root.plugin({name:'sample',inject:['ftaiFeatures'],apply(ctx){scopes.push(ctx.ftaiFeatures.createMessageScope({'zh-CN':{value:'当前'},'en-US':{value:'Current'}}));ctx.ftaiFeatures.register(feature('sample'))}})
 await plugin
 for(let i=0;i<10;i++){await plugin.restart();expect(platform.registry.store.getState().registrations).toHaveLength(1)}
 const callbacks=scopes.map(()=>vi.fn());scopes.forEach((scope,i)=>scope.subscribe(callbacks[i]!))
 platform.messages.apply('en-US')
 expect(callbacks.map(fn=>fn.mock.calls.length)).toEqual([...Array(10).fill(0),1])
 await plugin.dispose();expect(platform.registry.store.getState().registrations).toHaveLength(0)
 platform.dispose();await root.fiber.dispose()
})

it('启动钩子只接一次，命令、菜单、权限与选择随注册表变化；撤销不再劫持快捷键', async () => {
 const browser=foundationBrowser(), fixture=applicationFixture(), app=createApplication(fixture.services), registry=createFeatureRegistry()
 await app.ready
 const host=createFeatureHost(registry,app), setup=vi.fn(), cleanup=vi.fn(), run=vi.fn()
 let available=true
 const remove=registry.register({...feature('sample'),view:{component:Component,rail:{label:()=>'',icon:Component,activeIcon:Component,order:1},toolbar:{title:()=>''},internal:true},settings:{component:Component,label:()=>'',icon:Component,group:'personal',order:1},setup:()=>{setup();return cleanup},commands:[{id:'open',label:()=>app.foundation.messages.t('common.open'),run,available:()=>available,appMenu:'help',shortcut:{mac:'mod+shift+k',other:'mod+shift+k'}}]})
 expect(setup).not.toHaveBeenCalled();host.start();host.start();expect(setup).toHaveBeenCalledOnce()
 expect(host.openView('sample')).toBe(false)
 fixture.events.account.emit({user:null,internal:true,signIn:null,modelsFailure:null})
 expect(host.openView('sample')).toBe(true);expect(host.store.getState().view).toBe('feature:sample')
 expect(host.openSettings('sample')).toBe(true);expect(host.store.getState().settings).toBe('feature:sample')
 expect(app.foundation.keybindings.run('feature:sample:open')).toBe(true);expect(run).toHaveBeenCalledOnce()
 available=false;registry.invalidate();await flushFoundation()
 const key=browser.key({code:'KeyK',key:'K',shiftKey:true})
 expect(key.preventDefault).not.toHaveBeenCalled();expect(app.foundation.keybindings.run('feature:sample:open')).toBe(false)
 available=true;registry.invalidate();await app.foundation.preferences.setLocale('en-US');await flushFoundation()
 expect(fixture.services.foundation.menu.sync).toHaveBeenLastCalledWith([{key:'feature:sample:open',label:'Open',placement:'help'}])
 remove();expect(cleanup).toHaveBeenCalledOnce();expect(host.store.getState().view).toBeNull();expect(host.store.getState().settings).toBeNull()
 expect(app.foundation.keybindings.run('feature:sample:open')).toBe(false)
 expect(setup).toHaveBeenCalledOnce();host.dispose();host.dispose();registry.dispose();app.dispose()
})

it('单个启动/清理抛错不阻断其余资源，setup 内同步撤销不会复活命令', async () => {
 foundationBrowser();const app=createApplication(applicationFixture().services);await app.ready
 const registry=createFeatureRegistry(),host=createFeatureHost(registry,app),cleanup=vi.fn()
 registry.register({...feature('bad'),setup(){throw new Error('expected setup')}})
 registry.register({...feature('good'),setup:()=>cleanup})
 let remove=()=>{}
 remove=registry.register({...feature('self'),setup(){remove();return ()=>{throw new Error('expected cleanup')}},commands:[{id:'run',label:()=>'',run(){}}]})
 host.start();expect(app.foundation.keybindings.run('feature:self:run')).toBe(false)
 host.dispose();expect(cleanup).toHaveBeenCalledOnce();expect(logger.error).toHaveBeenCalledTimes(2)
 registry.dispose();app.dispose()
})

it('应用失败立即清理插件资源，保留的注册不能在迟到更新中重启',async()=>{
 foundationBrowser();const app=createApplication(applicationFixture().services);await app.ready
 const registry=createFeatureRegistry(),host=createFeatureHost(registry,app),cleanup=vi.fn(),setup=vi.fn(()=>cleanup)
 registry.register({...feature('sample'),setup});host.start();expect(setup).toHaveBeenCalledOnce()
 app.fail(new Error('expected failure'));expect(cleanup).toHaveBeenCalledOnce()
 registry.invalidate();registry.register({...feature('later'),setup});host.start();expect(setup).toHaveBeenCalledOnce()
 registry.dispose();host.dispose();app.dispose()
})

it('默认键写错只去掉默认绑定，菜单和显式命令仍可执行',async()=>{
 foundationBrowser();const fixture=applicationFixture(),app=createApplication(fixture.services);await app.ready
 const registry=createFeatureRegistry(),host=createFeatureHost(registry,app),run=vi.fn()
 registry.register({...feature('bad-key'),commands:[{id:'run',label:()=>'',run,appMenu:'help',shortcut:{mac:'bad shortcut',other:'bad shortcut'}}]})
 host.start();expect(app.foundation.keybindings.run('feature:bad-key:run')).toBe(true);expect(run).toHaveBeenCalledOnce()
 await flushFoundation();expect(fixture.services.foundation.menu.sync).toHaveBeenLastCalledWith([{key:'feature:bad-key:run',label:'',placement:'help'}])
 expect(app.foundation.keybindings.store.getState().effective.has('feature:bad-key:run')).toBe(false)
 host.dispose();registry.dispose();app.dispose()
})

it('没有默认键的命令仍恢复已有自定义，停用期间偏好保留而不占键',async()=>{
 foundationBrowser();const fixture=applicationFixture(),app=createApplication(fixture.services);await app.ready
 const registry=createFeatureRegistry(),host=createFeatureHost(registry,app),run=vi.fn()
 await app.foundation.keybindings.setBinding('feature:custom:run','mod+shift+k')
 const definition={...feature('custom'),commands:[{id:'run',label:()=>'',run}]}
 const remove=registry.register(definition);host.start()
 expect(app.foundation.keybindings.store.getState().effective.get('feature:custom:run')).toBe('mod+shift+k')
 remove();expect(app.foundation.keybindings.store.getState().effective.has('feature:custom:run')).toBe(false)
 expect(app.foundation.keybindings.store.getState().overrides['feature:custom:run']).toBe('mod+shift+k')
 registry.register(definition);expect(app.foundation.keybindings.store.getState().effective.get('feature:custom:run')).toBe('mod+shift+k')
 host.dispose();registry.dispose();app.dispose()
})

it('命令以自身对象为 this 执行，与菜单调用的语义一致',async()=>{
 foundationBrowser();const app=createApplication(applicationFixture().services);await app.ready
 const registry=createFeatureRegistry(),host=createFeatureHost(registry,app),received=vi.fn()
 registry.register({...feature('method'),commands:[{id:'run',label:()=>'',run(){received(this.id)}}]})
 host.start();app.foundation.keybindings.run('feature:method:run');expect(received).toHaveBeenCalledWith('run')
 host.dispose();registry.dispose();app.dispose()
})
