// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { browserExternalIpc } from '@shared/ipc/browser-external'
import { browserExternalService } from '@/services/browser-external.service'
import type { ExternalBrowserStatus } from '@shared/browser/external/protocol'
import { chromeRender } from './helpers/chrome-render'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const dispose of cleanup.splice(0)) await dispose();delete (window as unknown as Record<string,unknown>).electronAPI})
async function fixture(status:ExternalBrowserStatus={state:'disconnected',channel:'production',nativeHost:{state:'ready'},extensionInstalled:false}){const f=await chromeRender(status);cleanup.push(f.dispose);return f}
it('正式档未安装扩展时只有商店两步，第一步有按钮，第二步无按钮',async()=>{
  const f=await fixture();expect(f.row('storeOpen')).toBeDefined();expect(f.row('storeInstall')).toBeDefined();expect(f.row('storeOpen').querySelector('button')).not.toBeNull();expect(f.row('storeInstall').querySelector('button')).toBeNull();expect(f.row('build')).toBeUndefined();expect(f.row('loadUnpacked')).toBeUndefined()
})
it('商店按钮只提交一次，打开期间禁用，结束后可重试',async()=>{
  const f=await fixture();let finish!:(value:never)=>void;f.chrome.openWebStore.mockImplementation(()=>new Promise(resolve=>{finish=resolve}));const button=f.row('storeOpen').querySelector<HTMLButtonElement>('button')!;await act(async()=>{button.click();button.click()});expect(f.chrome.openWebStore).toHaveBeenCalledOnce();expect(button.disabled).toBe(true);await act(async()=>finish({ok:true,data:null} as never));expect(button.disabled).toBe(false)
})
it('正式与开发档从同一状态规则选择商店两步或手动加载四步',async()=>{
  const f=await fixture({state:'disconnected',channel:'dev',nativeHost:{state:'ready'},extensionInstalled:false});for(const step of ['build','developerMode','loadUnpacked','verify']) expect(f.row(step)).toBeDefined();expect(f.row('storeOpen')).toBeUndefined()
})
it('点击商店按钮经真实 desktop 服务走已登记的 openWebStore IPC',async()=>{
  const f=await fixture(), invoke=vi.fn(async()=>({ok:true,data:{ok:true}}));Object.defineProperty(window,'electronAPI',{configurable:true,value:{invoke}});f.chrome.openWebStore.mockImplementation(browserExternalService.openWebStore);await act(async()=>f.row('storeOpen').querySelector<HTMLButtonElement>('button')!.click());expect(invoke.mock.calls.filter(([channel])=>channel===browserExternalIpc.openWebStore.channel)).toHaveLength(1)
})
it('不支持平台不显示商店或开发引导，也没有操作按钮',async()=>{
  const f=await fixture({state:'unsupported',channel:'production'});expect(f.el.textContent).toContain(f.t('settings.browserExtension.unsupported'));expect(f.row('build')).toBeUndefined();expect(f.row('storeOpen')).toBeUndefined();expect(f.section().querySelector('button')).toBeNull()
})
