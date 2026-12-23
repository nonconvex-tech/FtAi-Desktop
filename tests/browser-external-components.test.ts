// @vitest-environment jsdom
import {act} from 'react'
import {afterEach,expect,it} from 'vitest'
import type {ExternalBrowserStatus} from '@shared/browser/external/protocol'
import {chromeRender} from './helpers/chrome-render'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const dispose of cleanup.splice(0))await dispose()})
async function mount(status:ExternalBrowserStatus,detail=false){const f=await chromeRender(status);cleanup.push(f.dispose);if(detail)await act(async()=>f.shell.setSettingsDetail('chrome'));return f}
const ready={state:'ready'} as const
it.each([{state:'installing'},{state:'failed',code:'host_install_failed'}] as const)('宿主未就绪时详情退回列表',async nativeHost=>{const f=await mount({state:'disconnected',nativeHost},true);expect(f.shell.store.getState().settings?.detail ?? null).toBeNull()})
it('切换或重复打开设置路由收回详情',async()=>{const f=await mount({state:'disconnected',nativeHost:ready},true);await act(async()=>f.shell.openSettings('browserData'));expect(f.shell.store.getState().settings?.detail ?? null).toBeNull();await act(async()=>{f.shell.setSettingsDetail('chrome');f.shell.openSettings('general')});expect(f.shell.store.getState().settings?.detail ?? null).toBeNull()})
