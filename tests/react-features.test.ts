import { Context } from 'cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeaturePlatform, FeatureService } from '@/feature-service'
import type { FeatureDefinition, FeatureMarkdownBlock, MessageScope } from '@ftai/plugin-sdk/features'
import { logger } from '@/lib/logger'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
afterEach(() => { vi.clearAllMocks() })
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
