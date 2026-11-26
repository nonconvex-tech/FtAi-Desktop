import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { capabilityError } from '@/stores/react/capabilities'
import { McpError, type McpServerEntry } from '@/services/mcp.service'
import { translate } from '@/i18n'
import { capabilitiesFixture } from './helpers/react-capabilities'
import { deferred } from './helpers/react-application'
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()) })
function entry(name: string, changes: Partial<McpServerEntry> = {}): McpServerEntry {
  return { name, config: { command: 'npx' }, state: 'ready', authStatus: 'unsupported', tools: [], ...changes }
}
async function fixture(servers: McpServerEntry[] = [], preferences = new Map<string, unknown>()) {
  const f = capabilitiesFixture()
  f.capabilities.mcp.list.mockResolvedValue(servers)
  f.services.foundation.persistence.get.mockImplementation(async (key, fallback) => preferences.get(key) ?? fallback)
  f.services.foundation.persistence.set.mockImplementation(async (key, value) => { preferences.set(key, value) })
  const app = createApplication(f.services); cleanup.push(app.dispose); await app.ready; await app.composer.refresh()
  return { ...f, app, preferences }
}
it('宿主连续推送合并刷新，后一次列表最终覆盖先前结果', async () => {
  const f = await fixture(), pending = deferred<McpServerEntry[]>()
  f.capabilities.mcp.list.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([entry('b')])
  const loading = f.app.composer.refresh()
  for (const [handler] of f.services.composer.mcp.onEvent.mock.calls) handler({ type: 'changed' })
  pending.resolve([entry('a')]); await loading
  await vi.waitFor(() => expect(f.app.composer.store.getState().servers.map(server => server.name)).toEqual(['b']))
})
it('启用与否看配置 enabled；开关与跟踪交给原服务并重新读目录', async () => {
  const f = await fixture([entry('a', { config: { command: 'x', enabled: false }, state: 'disabled' }), entry('b')])
  expect(f.app.composer.store.getState().servers.map(server => server.config.enabled !== false)).toEqual([false, true])
  const before = f.capabilities.mcp.list.mock.calls.length
  await f.app.capabilities!.setMcpEnabled('a', true)
  expect(f.capabilities.mcp.setEnabled).toHaveBeenCalledWith('a', true, undefined)
  expect(f.capabilities.tracking.trackMcpToggle).toHaveBeenCalledWith('a', true)
  expect(f.capabilities.mcp.list.mock.calls.length).toBeGreaterThan(before)
})
it('登录发起后等待宿主结果，推送结束 OAuth 等待', async () => {
  const f = await fixture([entry('remote', { config: { url: 'https://mcp.example.com' }, state: 'failed', authStatus: 'notLoggedIn' })])
  await f.app.capabilities!.login('remote')
  expect(f.capabilities.openExternal).toHaveBeenCalledWith('https://example.com/oauth')
  expect(f.app.capabilities!.store.getState().oauth.remote.pending).toBe(true)
  for (const [handler] of f.services.composer.mcp.onEvent.mock.calls) handler({ type: 'oauth', name: 'remote', success: false, error: 'access_denied' })
  expect(f.app.capabilities!.store.getState().oauth.remote).toEqual({ pending: false, success: false, error: 'access_denied' })
})
it('宿主技术说明保留，其余按错误码翻译', () => {
  expect(capabilityError(new McpError('invalidConfig', 'url is not supported for stdio servers'), translate)).toBe('url is not supported for stdio servers')
  expect(capabilityError(new McpError('serverExists'), translate)).toBe(translate('settings.mcpEditor.duplicateName'))
  expect(capabilityError(new McpError('oauthUnsupported'), translate)).toBe(translate('settings.mcpErrors.oauthUnsupported'))
})
it('忽略启动失败跨重启保持，重载不清；改配置或恢复后再失败重新提示', async () => {
  const values = [entry('a', { state: 'failed' }), entry('b', { state: 'failed', pack: 'p' }), entry('c')]
  const first = await fixture(values), names = () => first.app.composer.startupFailures().map(server => server.name)
  expect(names()).toEqual(['a', 'b'])
  await first.app.composer.ignoreStartupFailures(); expect(names()).toEqual([])
  await first.app.capabilities!.reloadMcp(); expect(names()).toEqual([])
  first.app.dispose()
  const next = await fixture(values, first.preferences), failures = () => next.app.composer.startupFailures().map(server => server.name)
  expect(failures()).toEqual([])
  await next.app.capabilities!.setMcpEnabled('b', true, 'p'); expect(failures()).toEqual(['b'])
  next.capabilities.mcp.list.mockResolvedValueOnce([entry('a'), values[1]])
  await next.app.composer.refresh(); await next.app.composer.refresh()
  expect(failures()).toEqual(['a', 'b'])
})
it('同名插件 MCP 不进用户列表或启动提示，能力包与用户服务器保留归属', async () => {
  const f = await fixture([entry('journal', { provider: 'sample-plugin', state: 'failed' }), entry('journal', { config: { command: 'user-command', enabled: false } }), entry('pack', { pack: 'demo', state: 'failed' })])
  const user = f.app.composer.store.getState().servers.filter(server => !server.provider && !server.pack)
  expect(user.map(server => server.name)).toEqual(['journal'])
  expect(user[0].config.command).toBe('user-command'); expect(user[0].config.enabled).toBe(false)
  expect(f.app.composer.startupFailures().map(server => server.name)).toEqual(['pack'])
})
it('忽略偏好慢水合时不闪提示，卸载后迟到读取不发布', async () => {
  const f = capabilitiesFixture(), preference = deferred<unknown>()
  f.services.foundation.persistence.get.mockImplementation((key, fallback) => key === 'mcp:ignored-startup-failures' ? preference.promise : Promise.resolve(fallback))
  f.capabilities.mcp.list.mockResolvedValue([entry('a', { state: 'failed' })])
  const app = createApplication(f.services); cleanup.push(app.dispose); await app.ready; await app.composer.refresh()
  expect(app.composer.startupFailures()).toEqual([])
  app.dispose(); const snapshot = app.composer.store.getState(); preference.resolve([]); await Promise.resolve()
  expect(app.composer.store.getState()).toBe(snapshot)
})
