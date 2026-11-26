import { afterEach, expect, it, vi } from 'vitest'
import { preferences, openExternal } from '@/public-api'
import * as app from '@/public-api'
import { createMessages } from '@/i18n/react'
import zhCN from '../packages/plugin-sdk/template/src/client/i18n/zh-CN'
import enUS from '../packages/plugin-sdk/template/src/client/i18n/en-US'
const external=vi.hoisted(()=>({open:vi.fn(async()=>{})}))
vi.mock('@/services/external-link.service',()=>({openExternalResource:external.open}))
const persistence=vi.hoisted(()=>({get:vi.fn(async(_key:string,fallback:unknown)=>fallback),set:vi.fn(async()=>{})}))
vi.mock('@/services',()=>({persistenceService:persistence}))
afterEach(()=>{vi.clearAllMocks()})
it('SDK 偏好沿用功能前缀，两份功能互相独立，拒绝可混淆的 id',async()=>{
 await preferences('first').get('count',0);await preferences('second').set('count',1)
 expect(persistence.get).toHaveBeenCalledWith('feature:first:count',0)
 expect(persistence.set).toHaveBeenCalledWith('feature:second:count',1)
 expect(()=>preferences('first:count')).toThrow('invalid_feature_id')
 expect('identity' in app).toBe(false);expect('service' in app).toBe(false)
})
it('React 模板双语键一致，所有新文案能在私有作用域编译',()=>{
 const keys=(tree:Record<string,unknown>,prefix=''):string[]=>Object.entries(tree).flatMap(([key,value])=>typeof value==='object'&&value!==null?keys(value as Record<string,unknown>,prefix+key+'.'):[prefix+key])
 expect(keys(zhCN).sort()).toEqual(keys(enUS).sort())
 const messages=createMessages('zh-CN'),scope=messages.scope({'zh-CN':zhCN,'en-US':enUS})
 for(const locale of ['zh-CN','en-US'] as const){messages.apply(locale);for(const key of keys(zhCN))expect(scope.t(key,{count:12})).not.toBe(key)}
 expect(scope.t('counter.value',{count:1},1)).toBe('Counted 1 time')
 expect(scope.t('counter.value',{count:2},2)).toBe('Counted 2 times')
 expect(scope.t('common.close')).toBe('common.close');messages.dispose()
})

it('React SDK 外链只交给已有服务处理 http(s)，拒绝本机和执行协议', async () => {
 for (const url of ['file:///tmp/proof', 'javascript:alert(1)', 'ftai://proof', 'bad url']) await expect(openExternal(url)).rejects.toThrow()
 expect(external.open).not.toHaveBeenCalled()
 await openExternal('https://example.test/proof')
 expect(external.open).toHaveBeenCalledWith({kind:'url',value:'https://example.test/proof'})
})
