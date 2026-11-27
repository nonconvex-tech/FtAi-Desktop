// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createBrowser } from '@/stores/react/browser'
import type { BrowserToolBackends } from '@/services/browser-tool.service'
import type { BrowserToolExecutor } from '@/stores/react/browser-tools'
import { applicationFixture, browserCall, deferred } from './helpers/react-application'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
import { browserToolServiceDesktop as browserToolService } from '@/services/desktop/browser-tool'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close(); document.body.innerHTML = ''; vi.useRealTimers(); vi.restoreAllMocks() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const fixture = () => browserRuntimeFixture(cleanup)

it('配置与常驻层到齐才登记执行器，重复挂层不建立第二份资源', async () => {
  const services = applicationFixture().services.browserRuntime, config = deferred<{ partition: string }>(), attach = vi.fn(() => () => {})
  services.guest.getGuestConfig.mockReturnValue(config.promise)
  const runtime = createBrowser(services, { available: () => true, retained: () => true, currentSession: () => 'a', title: () => 'A', t: key => key })
  cleanup.push(() => runtime.dispose())
  runtime.connect(attach); const layer = document.createElement('div'); runtime.setLayer(layer); runtime.setLayer(layer)
  await flush(); expect(attach).not.toHaveBeenCalled()
  config.resolve({ partition: 'persist:ftai-browser-test' }); await flush()
  expect(attach).toHaveBeenCalledTimes(1); expect(runtime.store.getState().ready).toBe(true)
})

it('新建 Guest 等待 dom-ready，标签寻址按原会话隔离，切会话和隐藏保留原节点', async () => {
  const f = await fixture(), a = await f.open(), b = await f.open('b')
  expect(a.target.webContentsId).toBe(101)
  expect(await a.backends.builtin.resolveTab(b.target.tabId)).toEqual({ status: 'not_found' })
  expect(a.backends.builtin.closeTab(b.target.tabId)).toBe('not_found')
  f.select('b'); expect(a.frame.closest('div')!.style.left).toContain('-')
  f.runtime.setHost(f.host, false); f.runtime.setHost(f.host, true); f.select('a')
  expect(f.layer.querySelectorAll('webview')).toHaveLength(2)
  expect(a.frame.isConnected).toBe(true); expect(a.backends.builtin.listTabs()).toHaveLength(1)
})

it('接替只改标签归属，Guest 身份和句柄不变，旧执行上下文失去标签控制', async () => {
  const f = await fixture(), a = await f.open(), frame = a.frame
  f.cancelled('a')
  f.runtime.moveSession('a', 'b'); f.select('b')
  expect(f.layer.querySelector('webview')).toBe(frame)
  expect(f.runtime.store.getState().tabs.get(a.target.tabId)).toMatchObject({ sessionId: 'b', webContentsId: a.target.webContentsId, turnId: undefined, generation: 0 })
  expect(a.backends.builtin.closeTab(a.target.tabId)).toBe('not_found')
  const b = await f.context('b')
  expect(b.chrome?.isControlCancelled()).toBe(true)
  f.runtime.closeAgentTabs('a')
  expect(f.layer.querySelector('webview')).toBe(frame)
  frame.dispatchEvent(new Event('did-finish-load'))
  expect(f.runtime.store.getState().tabs.get(a.target.tabId)?.sessionId).toBe('b')
})

it('取消不代表底层命令结束，真实执行未 settle 前拒绝改绑 Guest', async () => {
  const f = await fixture(), pending = deferred<Awaited<ReturnType<typeof f.services.execution.run>>>(), controller = new AbortController()
  f.services.execution.run.mockReturnValueOnce(pending.promise)
  const command = f.executor.execute(browserCall('active', 'a', 1), controller.signal)
  controller.abort(); f.executor.reset()
  expect(f.runtime.canMoveSession('a', 'b')).toBe(false)
  expect(() => f.runtime.moveSession('a', 'b')).toThrow('browser_execution_in_progress')
  pending.resolve({ kind: 'tabs', tabs: [] }); await command
  expect(f.runtime.canMoveSession('a', 'b')).toBe(true)
})

it('关闭/重建只操作本会话，重建必须等新句柄；旧 Guest 事件不能覆盖新一代', async () => {
  const f = await fixture(), a = await f.open(), old = a.target.webContentsId
  const pending = a.backends.builtin.recreateGuest(a.target.tabId, old)
  expect(a.frame.isConnected).toBe(false)
  const frame = f.layer.querySelector('webview')!; const current = f.ready(frame)
  a.frame.dispatchEvent(new Event('dom-ready'))
  expect(await pending).toBe(current)
  expect(f.runtime.store.getState().tabs.get(a.target.tabId)?.webContentsId).toBe(current)
  expect(a.backends.builtin.closeTab(a.target.tabId)).toBe('closed')
  expect(f.layer.querySelectorAll('webview')).toHaveLength(0)
})

it('不可见标签捕获临时透明进入视口，嵌套/异常退出后恢复 parked，命令携带实际 armed 尺寸', async () => {
  const f = await fixture(), a = await f.open()
  f.select('b')
  const container = a.frame.parentElement!, before = container.style.left
  await expect(a.backends.builtin.withTabArmedForCapture(a.target.tabId, async () => {
    expect(container.style.opacity).toBe('0'); expect(container.style.left).toBe(`${window.innerWidth - 2}px`); expect(container.style.top).toBe(`${window.innerHeight - 2}px`); expect(a.frame.style.pointerEvents).toBe('none')
    await a.backends.builtin.withTabArmedForCapture(a.target.tabId, async () => { expect(container.style.opacity).toBe('0') })
    expect(container.style.opacity).toBe('0')
    // invoke 契约由服务传入，这里只验证上下文不会把 armed 尺寸和目标会话丢掉。
    await a.backends.builtin.invoke({} as never, { tabId: a.target.tabId, webContentsId: a.target.webContentsId })
    // 没在侧栏里停稳过、不在侧栏显示时按 1280×720 排版，窗口放不下取最大 16:9（jsdom 窗口 1024×768 → 1024×576）。
    expect(f.services.execution.invoke.mock.calls.at(-1)?.[1]).toMatchObject({ armed: { width: 1024, height: 576 } })
    throw new Error('capture failed')
  })).rejects.toThrow('capture failed')
  expect(container.style.left).toBe(before); expect(container.style.opacity).toBe('1')
})

it('权限请求绑定 call id 和浏览器；调用取消后不会再向主进程执行命令', async () => {
  const f = await fixture(), controller = new AbortController(), context = await f.context('a', 2, controller.signal)
  await context.builtin.requestPermission({ kind: 'access', url: 'https://example.test/', origin: 'https://example.test' })
  expect(f.services.permission).toHaveBeenCalledWith('call', { browser: 'builtin', kind: 'access', url: 'https://example.test/', origin: 'https://example.test' })
  controller.abort()
  expect(await context.builtin.invoke({} as never, { tabId: 'browser:missing', webContentsId: 1 })).toMatchObject({ ok: false })
  expect(f.services.execution.invoke).not.toHaveBeenCalled()
  expect(await context.builtin.openTab()).toBeNull()
})

it('reset 后旧捕获完成只归还自己的落点，不隐藏下一轮正在进行的捕获', async () => {
  const f = await fixture(), a = await f.open(), first = deferred<void>(), second = deferred<void>()
  f.select('b')
  const old = a.backends.builtin.withTabArmedForCapture(a.target.tabId, () => first.promise)
  f.executor.reset()
  const next = await f.context('a', 2)
  const current = next.builtin.withTabArmedForCapture(a.target.tabId, () => second.promise)
  first.resolve(); await old
  expect(a.frame.parentElement!.style.opacity).toBe('0')
  second.resolve(); await current
  expect(a.frame.parentElement!.style.left).toContain('-')
  expect(a.frame.parentElement!.style.opacity).toBe('1')
})

it('轮末关掉这一轮的临时标签（断开调试连接、移除页面）；Chrome 只为真正请求过的会话收尾，重复轮末不重发', async () => {
  const f = await fixture(), a = await f.open(), b = await f.context('b')
  await a.backends.chrome!.browser.status()
  f.executor.finishTurn('a', 'a:1', true)
  expect(f.services.agent.detach).toHaveBeenCalledWith(a.target.tabId, a.target.webContentsId)
  expect(f.runtime.store.getState().tabs.has(a.target.tabId)).toBe(false)
  expect(a.frame.isConnected).toBe(false); expect(f.services.chrome.turnEnd).not.toHaveBeenCalled()
  await b.chrome!.browser.groupList({ conversationId: 'b', title: 'B' })
  f.executor.finishTurn('b', 'b:1', true); f.executor.finishTurn('b', 'b:1', true)
  expect(f.services.chrome.turnEnd).toHaveBeenCalledExactlyOnceWith({ conversationId: 'b', title: 'B' })
  expect(b.chrome!.isTurnEnded()).toBe(true)
})

it('Chrome 取消跨轮次保留，reset 只补发实际使用者，已收尾的迟到列标签不再登记使用', async () => {
  const f = await fixture(), a = await f.context(), b = await f.context('b')
  f.cancelled('a'); expect(a.chrome!.isControlCancelled()).toBe(true)
  expect((await f.context('a', 2)).chrome!.isControlCancelled()).toBe(true)
  await b.chrome!.browser.groupList({ conversationId: 'b', title: 'B' }); f.executor.reset()
  expect(f.services.chrome.turnEnd).toHaveBeenCalledTimes(1)
  await b.chrome!.browser.groupList({ conversationId: 'b', title: 'B' }); f.executor.reset()
  expect(f.services.chrome.turnEnd).toHaveBeenCalledTimes(1)
  f.executor.finishTurn('a', 'a:3', true)
  expect((await f.context('a', 1)).chrome!.isTurnEnded()).toBe(true)
})

it('实际 BrowserToolService 读取上下文闸门：Chrome 已取消/收尾时不向扩展发动作', async () => {
  const f = await fixture()
  f.services.execution.run.mockImplementation(browserToolService.run)
  f.cancelled('a')
  const call = { ...browserCall('cancel', 'a'), tool: 'browser_read' as const, arguments: { tabId: 'external:instance-a:42' } }
  expect(await f.executor.execute(call, new AbortController().signal)).toMatchObject({ kind: 'error', code: 'debugger_cancelled' })
  expect(f.services.chrome.readTab).not.toHaveBeenCalled()
  expect(f.services.chrome.status).not.toHaveBeenCalled()
  f.executor.finishTurn('b', 'b:2', true)
  expect(await f.executor.execute({ ...call, sessionId: 'b' }, new AbortController().signal)).toMatchObject({ kind: 'error', code: 'turn_stopped' })
  expect(f.services.chrome.groupList).not.toHaveBeenCalled()
})

it('页面进程退出保留故障句柄，显式重建可恢复；故障本身不会自动拉起另一个 Guest', async () => {
  const f = await fixture(), a = await f.open()
  a.frame.dispatchEvent(new Event('render-process-gone'))
  expect(f.layer.querySelector('webview')).toBeNull()
  expect(await a.backends.builtin.resolveTab(a.target.tabId)).toEqual({ status: 'ok', target: a.target })
  const pending = a.backends.builtin.recreateGuest(a.target.tabId, a.target.webContentsId)
  const current = f.ready()
  expect(await pending).toBe(current)
})

it('意外退出后等待重建期间标记恢复中并保持加载态，重建后撤掉', async () => {
  vi.useFakeTimers(); const f = await fixture(), a = await f.open()
  a.frame.dispatchEvent(new Event('render-process-gone'))
  expect(f.runtime.store.getState().tabs.get(a.target.tabId)).toMatchObject({ recovering: true, loading: true, failure: { code: 'renderer' } })
  await vi.advanceTimersByTimeAsync(150)
  expect(f.runtime.store.getState().tabs.get(a.target.tabId)?.recovering).toBe(false); expect(f.layer.querySelector('webview')).not.toBeNull()
})

it('新标签与跳到新地址时标题为空，由标签条按地址回退', async () => {
  const f = await fixture(), tab = f.runtime.openUserTab('a', 'https://example.com/')!
  expect(tab.title).toBe('')
  const frame = [...f.layer.querySelectorAll('webview')].at(-1)!; f.ready(frame)
  frame.dispatchEvent(Object.assign(new Event('page-title-updated'), { title: 'Example' })); expect(f.runtime.store.getState().tabs.get(tab.id)?.title).toBe('Example')
  frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://example.org/' })); expect(f.runtime.store.getState().tabs.get(tab.id)?.title).toBe('')
})

it('开合过渡期间按帧跟随宿主位移，到时停止', async () => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'setTimeout', 'clearTimeout'] })
  const f = await fixture(), a = await f.open(), container = a.frame.parentElement!
  f.runtime.select(a.target.tabId); expect(container.style.left).toBe('200px')
  f.runtime.followLayout(100)
  f.host.getBoundingClientRect = () => ({ left: 260, top: 100, width: 500, height: 400, right: 760, bottom: 500, x: 260, y: 100, toJSON() {} })
  await vi.advanceTimersByTimeAsync(20); expect(container.style.left).toBe('260px')
  await vi.advanceTimersByTimeAsync(200)
  f.host.getBoundingClientRect = () => ({ left: 300, top: 100, width: 500, height: 400, right: 800, bottom: 500, x: 300, y: 100, toJSON() {} })
  await vi.advanceTimersByTimeAsync(50); expect(container.style.left).toBe('260px')
})

it('畸形/旧 Guest 事件被忽略，整页截图按当前视口封顶并可收回；移除来源只释放该会话', async () => {
  const f = await fixture(), a = await f.open(), b = await f.open('b')
  a.frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'http://localhost:9375/page' }))
  f.event({ type: 'agent-capture-surface', guestWebContentsId: a.target.webContentsId, size: { width: 3000, height: 3000 } })
  expect(a.frame.parentElement!.style.width).toBe(window.innerWidth+'px'); expect(f.runtime.store.getState().tabs.get(a.target.tabId)?.captureSurface).toEqual({ width: 3000, height: 3000 })
  // 撑大的网页同样放在窗口右下角，只留 2 像素在窗口内。
  expect(a.frame.parentElement!.style.left).toBe(`${window.innerWidth - 2}px`); expect(a.frame.parentElement!.style.top).toBe(`${window.innerHeight - 2}px`)
  f.event({ type: 'agent-capture-surface', guestWebContentsId: 9999, size: null })
  expect(a.frame.parentElement!.style.opacity).toBe('0')
  f.event({ type: 'agent-capture-surface', guestWebContentsId: a.target.webContentsId, size: null })
  expect(a.frame.parentElement!.style.opacity).toBe('1'); expect(f.runtime.store.getState().tabs.get(a.target.tabId)?.captureSurface).toBeUndefined()
  f.sessions.delete('a'); f.runtime.reconcile()
  expect(a.frame.isConnected).toBe(false); expect(b.frame.isConnected).toBe(true)
})

it('销毁唤醒 Guest 就绪等待并清理所有计时器，初始化迟到不能登记执行器', async () => {
  vi.useFakeTimers()
  const f = await fixture(), context = await f.context(), pending = context.builtin.openTab()
  f.runtime.dispose()
  expect(await pending).toBeNull(); expect(vi.getTimerCount()).toBe(0); expect(f.layer.querySelectorAll('webview')).toHaveLength(0)
})

it('启动恢复排队至加载结束再放下一个，排队中关闭或销毁不会复活 Guest', async () => {
  const services = applicationFixture().services.browserRuntime
  const runtime = createBrowser(services, { available: () => true, retained: () => true, currentSession: () => 'a', title: () => 'A', t: key => key })
  cleanup.push(runtime.dispose)
  runtime.connect(() => () => {})
  for (let i = 0; i < 5; i++) runtime.openUserTab('a', 'https://example.test/', { id: 'browser:restore'+i, fromSnapshot: true })
  const layer = document.createElement('div'); document.body.append(layer); runtime.setLayer(layer); await flush()
  expect(layer.querySelectorAll('webview')).toHaveLength(3)
  runtime.closeTab('browser:restore3')
  layer.querySelector('webview')!.dispatchEvent(new Event('did-stop-loading')); await flush()
  expect(layer.querySelectorAll('webview')).toHaveLength(4)
  expect(layer.querySelector('[data-browser-tab-id="browser:restore3"]')).toBeNull()
  runtime.dispose(); await flush(); expect(layer.querySelectorAll('webview')).toHaveLength(0)
})

it('本地产物先以空白页attach，就绪后只加载一次原file地址，忽略占位导航',async()=>{const f=await fixture();const tab=f.runtime.openUserTab('a','file:///tmp/site/index.html')!;const frame=f.layer.querySelector('webview')!;expect((frame as unknown as {src:string}).src).toBe('about:blank');const loadURL=vi.fn(async()=>{});Object.defineProperty(frame,'loadURL',{value:loadURL});const blank=new Event('did-navigate');Object.assign(blank,{url:'about:blank'});frame.dispatchEvent(blank);f.ready(frame);frame.dispatchEvent(new Event('dom-ready'));await flush();expect(loadURL).toHaveBeenCalledExactlyOnceWith('file:///tmp/site/index.html');expect(f.runtime.store.getState().tabs.get(tab.id)?.url).toBe('file:///tmp/site/index.html');expect(f.runtime.openUserTab('a','javascript:alert(1)')).toBeNull();expect(f.runtime.openUserTab('a','ftp://example.invalid')).toBeNull()})

it('用户地址栏导航更新站点；本轮 Agent 动作与迟到页面跳转不授予新站点', async () => {
  const f = await fixture(), tab = f.runtime.openUserTab('a', 'https://start.test')!, frame = f.layer.querySelector('webview')! as any
  f.ready(frame); frame.loadURL = vi.fn(async () => {})
  const backends = await f.context()
  await backends.builtin.resolveTab(tab.id)
  backends.builtin.noteAgentAction(tab.id)
  frame.dispatchEvent(new Event('will-navigate')); frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://agent.test' }))
  expect(f.runtime.store.getState().tabs.get(tab.id)?.userSiteOrigin).toBe('https://start.test')
  f.runtime.navigate(tab.id, 'https://user.test'); frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://redirected.test' }))
  expect(f.runtime.store.getState().tabs.get(tab.id)?.userSiteOrigin).toBe('https://redirected.test')
  f.runtime.failAddress(tab.id, 'javascript:alert(1)'); expect(f.runtime.store.getState().tabs.get(tab.id)?.url).toBe('https://redirected.test'); expect(frame.loadURL).toHaveBeenCalledTimes(1)
})
it('导航错误的 Chromium commit 不提前撤错误页；只有新加载成功才恢复', async () => {
  const f = await fixture(), tab = f.runtime.openUserTab('a', 'https://fail.test')!, frame = f.layer.querySelector('webview')!
  f.ready(frame); frame.dispatchEvent(new Event('did-start-loading')); frame.dispatchEvent(Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -102, errorDescription: 'ERR_CONNECTION_REFUSED', validatedURL: 'https://fail.test' })); frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://fail.test' })); frame.dispatchEvent(new Event('did-finish-load'))
  expect(f.runtime.store.getState().tabs.get(tab.id)?.failure?.code).toBe(-102)
  frame.dispatchEvent(new Event('did-start-loading')); frame.dispatchEvent(new Event('did-finish-load')); expect(f.runtime.store.getState().tabs.get(tab.id)?.failure).toBeUndefined()
})
it('查找结果按 requestId 淘汰旧事件，隐藏关闭查找后不能复活状态', async () => {
  const f = await fixture(), tab = f.runtime.openUserTab('a', 'https://page.test')!, frame = f.layer.querySelector('webview')! as any
  f.ready(frame); frame.findInPage = vi.fn(() => 4); frame.stopFindInPage = vi.fn()
  f.runtime.find(tab.id, 'proof'); frame.dispatchEvent(Object.assign(new Event('found-in-page'), { result: { requestId: 3, matches: 99, activeMatchOrdinal: 1 } })); expect(f.runtime.store.getState().tabs.get(tab.id)?.find?.matches).toBe(0)
  frame.dispatchEvent(Object.assign(new Event('found-in-page'), { result: { requestId: 4, matches: 2, activeMatchOrdinal: 1 } })); expect(f.runtime.store.getState().tabs.get(tab.id)?.find?.matches).toBe(2)
  f.runtime.find(tab.id, null); frame.dispatchEvent(Object.assign(new Event('found-in-page'), { result: { requestId: 5, matches: 3, activeMatchOrdinal: 2 } })); expect(f.runtime.store.getState().tabs.get(tab.id)?.find).toBeUndefined(); expect(frame.stopFindInPage).toHaveBeenCalledWith('clearSelection')
})
it('持久导航栈先挂空白页，不重复 loadURL 或记录恢复访问；晚到查询不能复活关闭标签', async () => {
  const f = await fixture(), has = deferred<boolean>(), service = f.services.guest as any
  service.hasNavigationHistory = vi.fn(() => has.promise); service.recordVisit = vi.fn(async () => true)
  const tab = f.runtime.openUserTab('a', 'https://restore.test', { fromSnapshot: true })!
  await flush(); expect(f.layer.querySelector('webview')).toBeNull(); has.resolve(true); await flush()
  const frame = f.layer.querySelector('webview')! as any; expect(frame.src).toBe('about:blank'); frame.loadURL = vi.fn(async () => {}); f.ready(frame); frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://restore.test' })); expect(service.recordVisit).not.toHaveBeenCalled(); expect(frame.loadURL).not.toHaveBeenCalled()
  const wait = deferred<boolean>(); service.hasNavigationHistory.mockReturnValueOnce(wait.promise); const second = f.runtime.openUserTab('a', 'https://closed.test')!; f.runtime.closeTab(second.id); wait.resolve(false); await flush(); expect(f.layer.querySelectorAll('webview')).toHaveLength(1)
})
it('导航保存防抖合并，隐藏立即 flush；真实关页清理导航栈，应用销毁保留快照', async () => {
  vi.useFakeTimers(); const f = await fixture(), service = f.services.guest as any
  service.saveNavigationHistory = vi.fn(async () => true); service.recordVisit = vi.fn(async () => true)
  const tab = f.runtime.openUserTab('a', 'https://history.test')!, frame = f.layer.querySelector('webview')!; f.ready(frame)
  frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://history.test' })); frame.dispatchEvent(Object.assign(new Event('did-navigate-in-page'), { url: 'https://history.test#one', isMainFrame: true }))
  expect(service.saveNavigationHistory).not.toHaveBeenCalled(); f.runtime.flushNavigation(); expect(service.saveNavigationHistory).toHaveBeenCalledTimes(1); await vi.advanceTimersByTimeAsync(500); expect(service.saveNavigationHistory).toHaveBeenCalledTimes(1)
  expect(service.recordVisit).toHaveBeenCalledTimes(1); f.runtime.closeTab(tab.id); expect(service.clearNavigationHistory).toHaveBeenCalledWith(tab.id)
})
it('光标静止变淡，轮末释放后晚到指针不复活，关闭回收计时器', async () => {
  // 用户自己开的标签：轮末只释放、不关，才看得到释放之后的光标
  vi.useFakeTimers(); const f = await fixture(), tab = f.runtime.openUserTab('a', 'https://user.test/')!, frame = f.layer.querySelector(`[data-browser-tab-id="${tab.id}"] webview`)!
  const webContentsId = f.ready(frame), backends = await f.context('a', 1)
  expect(await backends.builtin.resolveTab(tab.id)).toMatchObject({ status: 'ok' })
  const a = { target: { tabId: tab.id, webContentsId }, frame }, cursor = a.frame.parentElement!.querySelector('.react-browser-agent-cursor') as HTMLElement
  f.event({ type: 'agent-pointer', guestWebContentsId: a.target.webContentsId, x: 50, y: 60, phase: 'click' }); expect(cursor.classList.contains('is-active')).toBe(true); expect(cursor.classList.contains('is-click')).toBe(true)
  await vi.advanceTimersByTimeAsync(2000); expect(cursor.classList.contains('is-idle')).toBe(true); f.executor.finishTurn('a', 'a:1', true); expect(cursor.classList.contains('is-active') || cursor.classList.contains('is-idle')).toBe(false)
  f.event({ type: 'agent-pointer', guestWebContentsId: a.target.webContentsId, x: 1, y: 1, phase: 'move' }); expect(cursor.classList.contains('is-active')).toBe(false); expect(cursor.style.transform).toBe('translate(50px,60px)'); f.runtime.closeTab(a.target.tabId); expect(vi.getTimerCount()).toBe(0)
})
it('只有真正清除过取消的手动输入才通知扩展恢复，不重复派发 resume', async () => {
  const f = await fixture(), service = f.services.chrome as any; service.resumeControl = vi.fn(async () => ({ ok: true, data: null }))
  f.runtime.clearCancelled('a'); expect(service.resumeControl).not.toHaveBeenCalled(); f.cancelled('a'); f.runtime.clearCancelled('a'); f.runtime.clearCancelled('a'); expect(service.resumeControl).toHaveBeenCalledOnce(); expect(service.resumeControl).toHaveBeenCalledWith({ conversationId: 'a' })
})

it('destroyed 延后到宏任务再摘除 DOM；即使 disconnectedCallback 抛错也不中断恢复，关闭时清掉挂起计时器', async () => {
  vi.useFakeTimers()
  const f = await fixture(), a = await f.open()
  const container = a.frame.parentElement!
  const originalRemove = container.remove.bind(container)
  vi.spyOn(container, 'remove').mockImplementation(() => {
    originalRemove()
    throw new Error('object null is not iterable (cannot read property Symbol(Symbol.iterator))')
  })
  // destroyed 同步派发栈内不摘除 DOM，避免重入 WebViewElement.disconnectedCallback。
  a.frame.dispatchEvent(new Event('destroyed'))
  expect(container.isConnected).toBe(true)
  expect(f.runtime.store.getState().tabs.get(a.target.tabId)?.recovering).toBeFalsy()
  await vi.advanceTimersByTimeAsync(0)
  expect(container.isConnected).toBe(false)
  expect(f.runtime.store.getState().tabs.get(a.target.tabId)).toMatchObject({
    recovering: true,
    loading: true,
    failure: { code: 'renderer', description: 'guest_destroyed' },
  })
  await vi.advanceTimersByTimeAsync(150)
  expect(f.runtime.store.getState().tabs.get(a.target.tabId)?.recovering).toBe(false)
  const rebuilt = f.layer.querySelector('webview')!
  expect(rebuilt).not.toBeNull()
  rebuilt.dispatchEvent(new Event('destroyed'))
  f.runtime.closeTab(a.target.tabId)
  expect(vi.getTimerCount()).toBe(0)
})
