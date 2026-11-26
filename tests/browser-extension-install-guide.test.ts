// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { extensionBuildCommand, installGuideDirectory } from '@/lib/browser/external/settings-ui'
import { chromeRender } from './helpers/chrome-render'
import type { ExternalBrowserStatus } from '@shared/browser/external/protocol'
const DEV:ExternalBrowserStatus={state:'disconnected',channel:'dev',nativeHost:{state:'ready'},extensionInstalled:false,extensionDirectory:'/repo/apps/browser-extension/dist/dev'}
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const dispose of cleanup.splice(0)) await dispose();vi.useRealTimers()})
async function fixture(){const f=await chromeRender(DEV);cleanup.push(f.dispose);return f}
it('开发档按序显示构建、开发者模式、加载已解压和确认连接四步',async()=>{
  const f=await fixture(), steps=['build','developerMode','loadUnpacked','verify'];expect(steps.map(step=>f.row(step)?.querySelector('.font-medium')?.textContent)).toEqual(steps.map(step=>f.t('settings.browserExtension.guide.'+step)))
  const order=f.rows().filter(row=>steps.some(step=>f.row(step)===row));expect(order).toEqual(steps.map(step=>f.row(step)))
  expect(f.row('build').textContent).toContain('pnpm build:browser-extension');expect(f.row('loadUnpacked').textContent).toContain('/repo/apps/browser-extension/dist/dev');expect(f.el.textContent).not.toContain('安装本机组件')
})
it('复制构建命令的反馈持续 1.5 秒，只影响当前行',async()=>{
  const f=await fixture();vi.useFakeTimers();const copy=f.row('build').querySelector<HTMLButtonElement>('button')!;await act(async()=>copy.click());expect(f.services.content.report.copyMarkdown).toHaveBeenCalledWith('pnpm build:browser-extension');expect(copy.textContent).toContain(f.t('common.copied'));expect(f.row('loadUnpacked').textContent).not.toContain(f.t('common.copied'))
  await act(async()=>vi.advanceTimersByTime(1499));expect(copy.textContent).toContain(f.t('common.copied'));await act(async()=>vi.advanceTimersByTime(1));expect(copy.textContent).toContain(f.t('common.copy'))
})
it('复制目录保留主进程提供的绝对路径',async()=>{
  const f=await fixture();await act(async()=>f.row('loadUnpacked').querySelector<HTMLButtonElement>('button')!.click());expect(f.services.content.report.copyMarkdown).toHaveBeenCalledWith('/repo/apps/browser-extension/dist/dev')
})
it('production 构建命令和目录的纯契约仍保留，正式主页面改由商店引导',()=>{
  expect(extensionBuildCommand('production')).toBe('pnpm build:browser-extension:production');expect(installGuideDirectory({state:'disconnected',channel:'production'})).toBe('apps/browser-extension/dist/production')
})
it('打开扩展管理页交给原服务，等待时禁用并拒绝重复提交',async()=>{
  const f=await fixture();let finish!:(value:never)=>void;f.chrome.openExtensionsPage.mockImplementation(()=>new Promise(resolve=>{finish=resolve}));const button=f.row('developerMode').querySelector<HTMLButtonElement>('button')!;await act(async()=>{button.click();button.click()});expect(button.disabled).toBe(true);expect(f.chrome.openExtensionsPage).toHaveBeenCalledOnce();await act(async()=>finish({ok:true,data:null} as never));expect(button.disabled).toBe(false)
})
it('确认连接只显示说明，不提供多余按钮',async()=>{
  const f=await fixture();expect(f.row('verify').querySelector('button')).toBeNull()
})
