import { afterEach, expect, it, vi } from 'vitest'
import { createWorkspace } from '@/stores/react/workspace'
import { createImportSettings } from '@/stores/react/import-settings'
import { applicationFixture, channel } from './helpers/react-application'
import type { ImportStatus } from '@/services/import.service'
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()); vi.useRealTimers() })
async function fixture(active: boolean | null) {
  vi.useFakeTimers(); const f = applicationFixture(), events = channel<[ImportStatus]>('import', [])
  const workspace = createWorkspace(f.services.foundation.persistence, f.services.session, key=>key); await workspace.hydrate()
  const importer = { importerActive: vi.fn(async()=>active), onStatus:events.subscribe, localStates:vi.fn(async()=>({sessions:{},pinnedProjectIds:[]})), report:vi.fn(async()=>({status:{state:'finished',steps:[]},items:[],legacy:{}})), rerun:vi.fn(async()=>{}) }
  const model = createImportSettings({ importer: importer as never,persistence:f.services.foundation.persistence,refresh:async()=>{} },workspace)
  cleanup.push(()=>{model.dispose();workspace.dispose()}); await model.connect(); return {model,importer,events}
}
it('20 秒无进度且行已启用未启动时提示，后来收到进度即恢复', async () => {
  const f = await fixture(false); await vi.advanceTimersByTimeAsync(19000); expect(f.importer.importerActive).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000); expect(f.model.store.getState().unavailable).toBe(true); expect(f.model.banner()).toEqual({mode:'unavailable'}); expect(f.model.available()).toBe(true)
  f.events.emit({state:'running',steps:[]}); expect(f.model.store.getState().unavailable).toBe(false)
})
it('未启用行或进度先到时不提示，卸载也撤销探测定时器', async () => {
  const f = await fixture(null); await vi.advanceTimersByTimeAsync(20000); expect(f.model.banner()).toBeNull(); expect(f.model.store.getState().unavailable).toBe(false)
  const other = await fixture(false); other.events.emit({state:'finished',steps:[]}); await vi.advanceTimersByTimeAsync(20000); expect(other.importer.importerActive).not.toHaveBeenCalled(); expect(other.model.store.getState().unavailable).toBe(false)
})
