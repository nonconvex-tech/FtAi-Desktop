// @vitest-environment jsdom
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {applyLocale,getLocalePreference,type LocalePreference} from '@/i18n'
import {NONCE,bridge,invoked,resultJson,seedSession,sendToolCall,stubPreload,type BridgeRoute,type ModelResponse} from './helpers/browser-bridge-fixture'
import {browserToolResult} from './helpers/browser-tool-harness'
import {browserFixture,connectBrowserFixture,resetBrowserFixture,panelFixture,sessionFixture,waitForBrowserFixture} from './helpers/react-browser-bridge'
import {placementOf,surfaceHost,installBrowserGlobals,flushLayer,type DomNode,type Placement} from './helpers/browser-placement'
import {BrowserAgentController} from '../apps/electron/main/browser/browser-agent-controller'
import {registerBrowserAgentIpc} from '../apps/electron/main/ipc/browser-agent.ipc'
import {VISIBLE_SIZE_SETTLE_MS} from '@/lib/browser/browser-entry-placement'
const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>(),
  controller: undefined as unknown,
}));

vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: any) => fixture.handlers.set(name, fn) } }));
vi.mock("../apps/electron/main/browser/browser-runtime", () => ({ getBrowserAgentController: () => fixture.controller }));
vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);


const WINDOW={width:1440,height:900},HOST={left:1000,top:40,width:420,height:800},HOST_OFFSCREEN={...HOST,left:-2880},USER_URL='https://user.example/inbox'
const timers:Array<()=>void>=[]
let previousLocale:LocalePreference='system'
beforeEach(()=>{resetBrowserFixture();fixture.handlers.clear();bridge.complete.mockClear();previousLocale=getLocalePreference();applyLocale('zh-CN')})
afterEach(()=>{timers.splice(0).forEach(f=>f());resetBrowserFixture();applyLocale(previousLocale);vi.unstubAllGlobals();document.body.replaceChildren()})
/** 直接读取产品资源层的真实DOM；只模拟Guest就绪、原生控制器与视口到位延迟。 */
async function harness(routes:Record<string,BridgeRoute>={}){seedSession('s1');sessionFixture.currentSessionId='s1';const {invoke}=stubPreload(routes);connectBrowserFixture();await waitForBrowserFixture();const globals=installBrowserGlobals(WINDOW),host=surfaceHost(HOST);browserFixture().runtime.setHost(host,true);await flushLayer();const root=browserFixture().layer;const run=async(tabId:string,tool:string,args:Record<string,unknown>,timeout?:number)=>{const call=sendToolCall({sessionId:'s1',tool,args:{tabId,...args}}),response=timeout?await waitResponse(call.callId,timeout):await call.response();return {response,payload:resultJson(response)}};return {invoke,globals,host,root,run,placement:(id:string)=>placementOf(root,id,WINDOW)}}
function userTab(url:string,guestId:number){const tab=panelFixture.openBrowser(url)!;panelFixture.attachBrowserGuest(tab.id,guestId);return tab.id}
async function waitResponse(callId:string,timeout:number):Promise<ModelResponse>{await vi.waitFor(()=>expect(bridge.complete.mock.calls.some(([id])=>id===callId)).toBe(true),{timeout});return browserToolResult(bridge.complete.mock.calls.find(([id])=>id===callId)![1],{nonce:()=>NONCE})}
function placementProbe(read:(tabId:string)=>Placement|null){const seen:Array<{channel:string;tabId:string;placement:Placement|null;params:Record<string,any>}>=[];const route=(channel:string,data:unknown=null):BridgeRoute=>params=>{seen.push({channel,tabId:params.tabId,placement:read(params.tabId),params});return {ok:true,data}};return {seen,route}}
// 没在侧栏里停稳过的标签，不在侧栏显示时按 1280×720 排版（窗口 1440×900 放得下）；停稳过的沿用上次的侧栏尺寸。
const ARMED_SIZE={width:1280,height:720},SIDE_SIZE={width:HOST.width,height:HOST.height},SHOT={dataUrl:'data:image/jpeg;base64,AAAA',width:40,height:40,scale:1,kind:'region'}
describe("设置页打开、主内容整块移出窗口时，「当前显示」的标签按不可见处理", () => {
  async function settingsOpen(routes: Record<string, BridgeRoute>) {
    const h = await harness(routes);
    const tabId = userTab(USER_URL, 7);
    await flushLayer();
    expect(h.placement(tabId), "前提：设置页打开前，这个标签落在右栏里").toMatchObject({ inViewport: true, left: HOST.left });
    // 进设置页：设置视图打开，AppShell 把主内容整块移到窗口外（尺寸不变）
    browserFixture().runtime.blockInteraction(true);
    h.host.rect = { ...HOST_OFFSCREEN };
    await flushLayer();
    expect(panelFixture.activeTabId, "前提：这个标签仍是右栏的当前标签").toBe(tabId);
    expect(h.placement(tabId), "前提：webview 已经跟着主内容移到窗口外").toMatchObject({ inViewport: false });
    return { ...h, tabId };
  }

  it("按坐标点击：命令到达主进程时，这个标签已挪进窗口内的 armed 落点（透明），而不是停在窗口外", async () => {
    let rootNode: DomNode | undefined;
    const probe = placementProbe((tabId) => placementOf(rootNode!, tabId, WINDOW));
    const h = await settingsOpen({ ftai_browser_agent_click: probe.route("ftai_browser_agent_click") });
    rootNode = h.root;

    const { response, payload } = await h.run(h.tabId, "browser_click", { x: 10, y: 20 });

    expect(response.success, JSON.stringify(payload)).toBe(true);
    expect(probe.seen).toHaveLength(1);
    expect(probe.seen[0].placement, "命令到达时的落点").toMatchObject({ inViewport: true, opacity: "0" });
    // armed 的命令在载荷顶层带 armed: { width, height }（落点的 CSS 尺寸），主进程据此等视口到位
    expect(probe.seen[0].params.armed, "载荷里的 armed 是落点的 CSS 尺寸").toEqual(ARMED_SIZE);
  });

  it("区域截图：同样先挪进窗口内的 armed 落点再截", async () => {
    let rootNode: DomNode | undefined;
    const probe = placementProbe((tabId) => placementOf(rootNode!, tabId, WINDOW));
    const h = await settingsOpen({ ftai_browser_agent_screenshot: probe.route("ftai_browser_agent_screenshot", SHOT) });
    rootNode = h.root;

    const { response } = await h.run(h.tabId, "browser_screenshot", { region: { x: 0, y: 0, width: 20, height: 20 } });

    expect(response.success).toBe(true);
    expect(probe.seen[0].placement, "命令到达时的落点").toMatchObject({ inViewport: true, opacity: "0" });
    expect(probe.seen[0].params.armed).toEqual(ARMED_SIZE);
  });

  it("视口截图：照旧在窗口内的 armed 落点截（回归）", async () => {
    let rootNode: DomNode | undefined;
    const probe = placementProbe((tabId) => placementOf(rootNode!, tabId, WINDOW));
    const h = await settingsOpen({ ftai_browser_agent_screenshot: probe.route("ftai_browser_agent_screenshot", { ...SHOT, kind: "viewport" }) });
    rootNode = h.root;

    await h.run(h.tabId, "browser_screenshot", {});

    expect(probe.seen[0].placement).toMatchObject({ inViewport: true, opacity: "0" });
  });

  it("对照：设置页关着、标签就在右栏里时，按坐标点击不进 armed，原地执行", async () => {
    let rootNode: DomNode | undefined;
    const probe = placementProbe((tabId) => placementOf(rootNode!, tabId, WINDOW));
    const h = await harness({ ftai_browser_agent_click: probe.route("ftai_browser_agent_click") });
    rootNode = h.root;
    const tabId = userTab(USER_URL, 7);
    await flushLayer();

    await h.run(tabId, "browser_click", { x: 10, y: 20 });

    expect(probe.seen[0].placement).toMatchObject({ inViewport: true, left: HOST.left });
    expect(probe.seen[0].placement!.opacity).not.toBe("0");
    // 不在 armed 落点上的命令不带 armed 字段，主进程不白等
    expect(probe.seen[0].params, "可见标签的命令不带 armed").not.toHaveProperty("armed");
  });

  it("可见标签截视口图——落点仍是右栏里的 visible，载荷不带 armed 字段", async () => {
    let rootNode: DomNode | undefined;
    const probe = placementProbe((tabId) => placementOf(rootNode!, tabId, WINDOW));
    const h = await harness({ ftai_browser_agent_screenshot: probe.route("ftai_browser_agent_screenshot", { ...SHOT, kind: "viewport" }) });
    rootNode = h.root;
    const tabId = userTab(USER_URL, 7);
    await flushLayer();

    await h.run(tabId, "browser_screenshot", {});

    expect(probe.seen[0].placement).toMatchObject({ inViewport: true, left: HOST.left });
    expect(probe.seen[0].params).not.toHaveProperty("armed");
  });
});

describe("armed 按标签分别记", () => {
  /** 主进程截图命令先挂着，按标签逐个放行。 */
  function heldScreenshots(read: (tabId: string) => Placement | null) {
    const waiting = new Map<string, () => void>();
    const route: BridgeRoute = (params) => new Promise((resolveRoute) => {
      waiting.set(params.tabId, () => resolveRoute({ ok: true, data: { ...SHOT, kind: "viewport" } }));
    });
    return { waiting, route, read };
  }

  it("两个不可见标签同时处于 armed：两个都在窗口内透明摆着；先结束的复位，另一个仍在 armed", async () => {
    let rootNode: DomNode | undefined;
    const held = heldScreenshots((tabId) => placementOf(rootNode!, tabId, WINDOW));
    const h = await harness({ ftai_browser_agent_screenshot: held.route });
    rootNode = h.root;
    const first = userTab("https://user.example/a", 7);
    const second = userTab("https://user.example/b", 8);
    userTab("https://user.example/front", 9);
    await flushLayer();
    expect(h.placement(first), "前提：两个标签都不是当前显示的，停在窗口外").toMatchObject({ inViewport: false });
    expect(h.placement(second)).toMatchObject({ inViewport: false });

    const firstCall = sendToolCall({ sessionId: "s1", tool: "browser_screenshot", args: { tabId: first } });
    await vi.waitFor(() => expect(held.waiting.has(first)).toBe(true));
    const secondCall = sendToolCall({ sessionId: "s1", tool: "browser_screenshot", args: { tabId: second } });
    await vi.waitFor(() => expect(held.waiting.has(second)).toBe(true));
    await flushLayer();

    expect(h.placement(first), "第二个标签进 armed 之后，第一个仍在 armed").toMatchObject({ inViewport: true, opacity: "0" });
    expect(h.placement(second)).toMatchObject({ inViewport: true, opacity: "0" });

    held.waiting.get(first)!();
    await firstCall.response();
    await flushLayer();

    expect(h.placement(first), "第一个结束后复位到窗口外").toMatchObject({ inViewport: false });
    expect(h.placement(second), "第二个还没结束：仍在 armed，不能被一起复位").toMatchObject({ inViewport: true, opacity: "0" });

    held.waiting.get(second)!();
    await secondCall.response();
    await flushLayer();
    expect(h.placement(second)).toMatchObject({ inViewport: false });
  });
});

// —— 端到端：主进程是真实的 IPC 注册与控制器；Guest 的视口滞后于容器尺寸 ——

function image(width: number, height: number): any {
  return {
    getSize: () => ({ width, height }),
    // 0 宽或 0 高的视图交回的是空图，真实 NativeImage 的 isEmpty() 为 true
    isEmpty: () => width <= 0 || height <= 0,
    resize: (options: { width: number }) => image(options.width, width > 0 ? Math.round(height * options.width / width) : 0),
    toJPEG: () => Buffer.from(width > 0 && height > 0 ? "jpeg" : ""),
  };
}

type Size = { width: number; height: number };
const same = (a: Size, b: Size) => a.width === b.width && a.height === b.height;

/**
 * Guest 的视口：跟着常驻层里这个标签容器的尺寸走，但每次容器尺寸变了，要过 lagMs 才变过去（lagMs 为 Infinity 时一直不变）。
 * 每 4 毫秒看一次容器，所以「挪进 armed → 复位」之间视口也会跟着来回变；DPR 为 1。
 */
function laggingGuest(guestId: number, url: string, container: () => Size | null) {
  const state = { lagMs: 0, shown: container() ?? { width: 800, height: 600 }, pending: null as null | { size: Size; since: number } };
  const tick = () => {
    const actual = container();
    if (!actual || Number.isNaN(actual.width)) return;
    if (same(actual, state.shown)) { state.pending = null; return; }
    if (!state.pending || !same(state.pending.size, actual)) state.pending = { size: actual, since: Date.now() };
    if (Date.now() - state.pending.since >= state.lagMs) { state.shown = actual; state.pending = null; }
  };
  const timer = setInterval(tick, 4);
  timers.push(() => clearInterval(timer));
  const viewport = () => { tick(); return { ...state.shown }; };

  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let attached = false;
  const respond = (method: string, params: Record<string, unknown>) => {
    const v = viewport();
    if (method === "Page.getLayoutMetrics") {
      const box = { pageX: 0, pageY: 0, clientWidth: v.width, clientHeight: v.height };
      const content = { x: 0, y: 0, width: v.width, height: v.height * 3 };
      return { cssLayoutViewport: box, cssVisualViewport: { ...box, offsetX: 0, offsetY: 0, scale: 1, zoom: 1 }, cssContentSize: content, layoutViewport: box, visualViewport: box, contentSize: content };
    }
    if (method === "Runtime.evaluate") {
      const win: Record<string, unknown> = { innerWidth: v.width, innerHeight: v.height, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scrollTo: () => {} };
      win.window = win;
      const value = new Function("window", "with (window) { return eval(arguments[1]); }")(win, String(params.expression ?? ""));
      return { result: { type: typeof value, value } };
    }
    return {};
  };
  const debuggerApi = {
    isAttached: () => attached,
    attach: vi.fn(() => { attached = true; }),
    detach: vi.fn(() => { attached = false; }),
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (!attached) throw new Error("No target available");
      return respond(method, params);
    }),
    on: vi.fn(() => debuggerApi), removeListener: vi.fn(() => debuggerApi), off: vi.fn(() => debuggerApi),
  };
  const guest: any = {
    id: guestId,
    debugger: debuggerApi,
    hostWebContents: { isDestroyed: () => false, send: vi.fn() },
    on: () => guest, once: () => guest, removeListener: () => guest,
    isDestroyed: () => false, isLoading: () => false,
    getURL: () => url, getTitle: () => "收件箱",
    reload: vi.fn(), sendInputEvent: vi.fn(),
    capturePage: vi.fn(async (rect?: Size) => {
      const size = rect ?? viewport();
      return image(Math.round(size.width), Math.round(size.height));
    }),
    navigationHistory: { canGoBack: () => true, canGoForward: () => true, goBack: vi.fn(), goForward: vi.fn() },
  };
  const mouse = (type: string) => calls.filter((call) => call.method === "Input.dispatchMouseEvent" && call.params.type === type).map((call) => call.params);
  return { guest, state, mouse, viewport };
}

describe("进 armed 以后先等视口变到 armed 尺寸，再换算坐标（端到端）", () => {
  /**
   * 一个不可见标签（不是当前显示的），Guest 视口滞后；主进程命令交给真实 IPC 处理器与真实控制器。
   * parked 与 armed 同为 1280×720，挪进 armed 时容器尺寸不变。要让 Guest 视口与 armed 不同，
   * 用真实情形：这个标签刚在侧栏里显示过（Guest 视口是侧栏的 420×800），随即被切走，agent 紧接着操作它；
   * 切走那一刻起视口过 lagMs 才变回 1280×720。
   */
  async function endToEnd(lagMs: number) {
    let rootNode: DomNode | undefined;
    let tabId = "";
    const fake = laggingGuest(7, USER_URL, () => {
      if (!rootNode || !tabId) return null;
      const placement = placementOf(rootNode, tabId, WINDOW);
      return placement ? { width: placement.width, height: placement.height } : null;
    });
    fixture.controller = new BrowserAgentController({ resolveManagedGuest: (id: unknown) => (id === 7 ? fake.guest : null) } as never, { cdpCommandTimeoutMs: 5_000 });
    registerBrowserAgentIpc();
    // 内置浏览器的主进程命令一律交给真实的 IPC 处理器（含入参校验）与真实的控制器
    const toMain = new Proxy({} as Record<string, BridgeRoute>, {
      get: (_target, channel: string) => (channel.startsWith("ftai_browser_agent_") && fixture.handlers.has(channel)
        ? (params: Record<string, any>) => fixture.handlers.get(channel)!({}, params)
        : undefined),
    });
    const h = await harness(toMain);
    rootNode = h.root;
    tabId = userTab(USER_URL, 7);
    await flushLayer();
    const front = userTab("https://user.example/front", 9);
    await flushLayer();
    expect(h.placement(tabId), "前提：这个标签不是当前显示的，停在窗口外").toMatchObject({ inViewport: false });
    // 先在视口立刻跟上的情况下截一张视口图作参照：在 armed 落点截，参照是 armed 尺寸
    fake.state.lagMs = 0;
    const shot = await h.run(tabId, "browser_screenshot", {});
    expect(shot.response.success, `参照截图失败：${JSON.stringify(shot.payload)}`).toBe(true);
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));
    // 这个标签在侧栏里显示一下：Guest 视口变成侧栏尺寸
    browserFixture().runtime.select(tabId);
    await flushLayer();
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    expect(fake.viewport(), "前提：在侧栏里显示时 Guest 视口是侧栏尺寸 420×800").toEqual(SIDE_SIZE);
    // 切回另一个标签：这个标签又不显示了，落点回到 1280×720，Guest 视口要过 lagMs 才跟过去
    fake.state.lagMs = lagMs;
    browserFixture().runtime.select(front);
    await flushLayer();
    expect(h.placement(tabId), "前提：这个标签又不是当前显示的，停在窗口外").toMatchObject({ inViewport: false, width: ARMED_SIZE.width, height: ARMED_SIZE.height });
    return { ...h, fake, tabId };
  }

  it("对照：视口立刻跟上时，按坐标点击照常点中（证明下面几条的红来自视口滞后，不是搭法问题）", async () => {
    const s = await endToEnd(0);

    const { response, payload } = await s.run(s.tabId, "browser_click", { x: 100, y: 200 });

    expect(response.success, JSON.stringify(payload)).toBe(true);
    expect(s.fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 100, y: 200 })]);
  });

  it("按坐标点击：视口 100 毫秒后才变到 armed 尺寸——等它变过去再换算，不报 screenshot_required，点在截图上那个位置", async () => {
    const s = await endToEnd(100);

    const started = Date.now();
    const { response, payload } = await s.run(s.tabId, "browser_click", { x: 100, y: 200 });
    const took = Date.now() - started;

    // 确实走了等待这条路（视口要 100 毫秒才到位），不是一上来就对得上
    expect(took, `只等了 ${took}ms`).toBeGreaterThanOrEqual(50);
    expect(payload.code, JSON.stringify(payload)).not.toBe("browser_screenshot_required");
    expect(response.success).toBe(true);
    expect(s.fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 100, y: 200 })]);
  });

  it("区域截图：同样等视口变过去再截，不报 screenshot_required", async () => {
    const s = await endToEnd(100);

    const started = Date.now();
    const { response, payload } = await s.run(s.tabId, "browser_screenshot", { region: { x: 10, y: 10, width: 50, height: 40 } });
    const took = Date.now() - started;

    expect(took, `只等了 ${took}ms`).toBeGreaterThanOrEqual(50);
    expect(payload.code, JSON.stringify(payload)).not.toBe("browser_screenshot_required");
    expect(response.success).toBe(true);
    expect(resultJson({ contentItems: response.contentItems.slice(1) })).toMatchObject({ kind: "region" });
  });

  // 上限 1 秒（每 16 毫秒读一次，沿用整页截图的等待）：到上限照常报错、不挂死，且约 1 秒时返回
  it("视口一直变不过去：约 1 秒时照常报 browser_screenshot_required，不挂死", async () => {
    // Guest 视口停在侧栏的 420×800、一直变不回 1280×720
    const s = await endToEnd(Number.POSITIVE_INFINITY);

    const started = Date.now();
    const { payload } = await s.run(s.tabId, "browser_click", { x: 100, y: 200 }, 20_000);
    const took = Date.now() - started;

    expect(payload.code).toBe("browser_screenshot_required");
    expect(took, `等了 ${took}ms 才报错；应等到约 1 秒的上限`).toBeGreaterThanOrEqual(800);
    expect(took, `等了 ${took}ms 才报错`).toBeLessThan(2_500);
    expect(s.fake.mouse("mousePressed")).toEqual([]);
    expect(invoked(s.invoke, "ftai_browser_agent_click")).toHaveLength(1);
  }, 30_000);
});

// —— 右栏收起后 Guest 视口为 0 宽 ——

describe("右栏收起后截图交回 0×0 空图", () => {
  /**
   * 现场：右栏收起动画最后一帧把 parked 宽度留成不到 1 像素，guest 视口宽度变成 0；挪进 armed 落点之后，
   * guest 要过一会儿才变到 armed 尺寸。这里的 Guest：没挪进 armed（常驻层里不在窗口内、或不透明）时视口是 0 宽；
   * 挪进 armed 之后，过 lagMs 才变成容器的 armed 尺寸（lagMs 为 Infinity 时一直是 0 宽）。
   */
  async function collapsedPanelEndToEnd(lagMs: number) {
    let rootNode: DomNode | undefined;
    let tabId = "";
    const fake = laggingGuest(7, USER_URL, () => {
      if (!rootNode || !tabId) return null;
      const placement = placementOf(rootNode, tabId, WINDOW);
      if (!placement) return null;
      const armed = placement.inViewport && placement.opacity === "0";
      return armed ? { width: placement.width, height: placement.height } : { width: 0, height: placement.height };
    });
    fixture.controller = new BrowserAgentController({ resolveManagedGuest: (id: unknown) => (id === 7 ? fake.guest : null) } as never, { cdpCommandTimeoutMs: 5_000 });
    registerBrowserAgentIpc();
    const toMain = new Proxy({} as Record<string, BridgeRoute>, {
      get: (_target, channel: string) => (channel.startsWith("ftai_browser_agent_") && fixture.handlers.has(channel)
        ? (params: Record<string, any>) => fixture.handlers.get(channel)!({}, params)
        : undefined),
    });
    const h = await harness(toMain);
    rootNode = h.root;
    tabId = userTab(USER_URL, 7);
    await flushLayer();
    userTab("https://user.example/front", 9);
    await flushLayer();
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    expect(fake.viewport().width, "前提：这个不可见标签的 guest 视口是 0 宽").toBe(0);
    fake.state.lagMs = lagMs;
    return { ...h, fake, tabId };
  }

  // parked 不会被收起动画带成接近 0（动画中途的尺寸不记）；但 Guest 视口滞后、甚至还是 0 宽的保护仍要保住：
  // 这里的 Guest 不在 armed 时视口一直是 0 宽，与 parked 落点多大无关。
  it("截视口图时 Guest 视口还是 0 宽，50 毫秒后才变到 armed 尺寸——等它到位再截，截出 armed 尺寸的非空图", async () => {
    const s = await collapsedPanelEndToEnd(50);

    const { response, payload } = await s.run(s.tabId, "browser_screenshot", {});

    expect(response.success, JSON.stringify(payload)).toBe(true);
    const result = resultJson({ contentItems: response.contentItems.slice(1) });
    expect(result).toMatchObject({ status: "ok", kind: "viewport" });
    expect(result.width, "截出来的图宽度大于 0").toBeGreaterThan(0);
    expect(result.height, "截出来的图高度大于 0").toBeGreaterThan(0);
    // 等视口到达载荷里 armed 给的尺寸（DPR 1，图片与 CSS 同尺寸）
    expect(result).toMatchObject({ width: ARMED_SIZE.width, height: ARMED_SIZE.height });
  });

  it("Guest 视口停在侧栏的 420×800、armed 落点 1280×720，guest 100 毫秒后才变过去——截图等到 1280×720 才截，之后的坐标点击同样等到 1280×720、点在截图上那个位置", async () => {
    let rootNode: DomNode | undefined;
    let tabId = "";
    const fake = laggingGuest(7, USER_URL, () => {
      if (!rootNode || !tabId) return null;
      const placement = placementOf(rootNode, tabId, WINDOW);
      return placement ? { width: placement.width, height: placement.height } : null;
    });
    fixture.controller = new BrowserAgentController({ resolveManagedGuest: (id: unknown) => (id === 7 ? fake.guest : null) } as never, { cdpCommandTimeoutMs: 5_000 });
    registerBrowserAgentIpc();
    const toMain = new Proxy({} as Record<string, BridgeRoute>, {
      get: (_target, channel: string) => (channel.startsWith("ftai_browser_agent_") && fixture.handlers.has(channel)
        ? (params: Record<string, any>) => fixture.handlers.get(channel)!({}, params)
        : undefined),
    });
    const h = await harness(toMain);
    rootNode = h.root;
    tabId = userTab(USER_URL, 7);
    await flushLayer();
    const front = userTab("https://user.example/front", 9);
    await flushLayer();
    fake.state.lagMs = 100;
    /** 让这个标签在侧栏里显示一下再切走：Guest 视口先到侧栏尺寸，切走后要 100 毫秒才回到 1280×720。 */
    const showThenHide = async () => {
      browserFixture().runtime.select(tabId);
      await flushLayer();
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
      expect(fake.viewport(), "前提：在侧栏里显示时 Guest 视口是 420×800").toEqual(SIDE_SIZE);
      browserFixture().runtime.select(front);
      await flushLayer();
      expect(h.placement(tabId), "前提：切走后落点是 1280×720").toMatchObject({ inViewport: false, width: ARMED_SIZE.width, height: ARMED_SIZE.height });
    };

    await showThenHide();
    const shot = await h.run(tabId, "browser_screenshot", {});
    expect(shot.response.success, JSON.stringify(shot.payload)).toBe(true);
    expect(resultJson({ contentItems: shot.response.contentItems.slice(1) }), "截图要等视口到 1280×720 才截")
      .toMatchObject({ kind: "viewport", width: ARMED_SIZE.width, height: ARMED_SIZE.height });

    await showThenHide();
    const click = await h.run(tabId, "browser_click", { x: 100, y: 200 });

    expect(click.payload.code, JSON.stringify(click.payload)).not.toBe("browser_screenshot_required");
    expect(click.response.success).toBe(true);
    expect(fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 100, y: 200 })]);
  });

  it("到上限仍不到位（guest 一直是 0 宽）：截图按失败交回，不交回 status: ok；约 1 秒时返回", async () => {
    const s = await collapsedPanelEndToEnd(Number.POSITIVE_INFINITY);

    const started = Date.now();
    const { response, payload } = await s.run(s.tabId, "browser_screenshot", {}, 20_000);
    const took = Date.now() - started;

    expect(payload.status, JSON.stringify(payload)).toBe("error");
    expect(payload.code).toBe("browser_command_failed");
    expect(response.contentItems.some((item) => item.type === "inputImage"), "失败时不交回图片").toBe(false);
    expect(took, `等了 ${took}ms 才交回；应等到约 1 秒的上限`).toBeGreaterThanOrEqual(800);
    expect(took, `等了 ${took}ms 才交回`).toBeLessThan(2_500);
  }, 30_000);

  it("可见标签不白等：右栏被拖窄后按坐标点击（不进 armed），立刻报 screenshot_required，不等满 1 秒", async () => {
    let rootNode: DomNode | undefined;
    let tabId = "";
    const fake = laggingGuest(7, USER_URL, () => {
      if (!rootNode || !tabId) return null;
      const placement = placementOf(rootNode, tabId, WINDOW);
      return placement ? { width: placement.width, height: placement.height } : null;
    });
    fixture.controller = new BrowserAgentController({ resolveManagedGuest: (id: unknown) => (id === 7 ? fake.guest : null) } as never, { cdpCommandTimeoutMs: 5_000 });
    registerBrowserAgentIpc();
    const toMain = new Proxy({} as Record<string, BridgeRoute>, {
      get: (_target, channel: string) => (channel.startsWith("ftai_browser_agent_") && fixture.handlers.has(channel)
        ? (params: Record<string, any>) => fixture.handlers.get(channel)!({}, params)
        : undefined),
    });
    const h = await harness(toMain);
    rootNode = h.root;
    tabId = userTab(USER_URL, 7);
    await flushLayer();
    expect(h.placement(tabId), "前提：这个标签就在右栏里").toMatchObject({ inViewport: true, left: HOST.left, width: HOST.width });
    const shot = await h.run(tabId, "browser_screenshot", {});
    expect(shot.response.success, "前提：参照截图成功").toBe(true);
    // 用户把右栏拖窄：宿主变窄，webview 跟着变窄，视口与参照截图对不上
    h.host.rect = { ...HOST, left: HOST.left + 40, width: HOST.width - 40 };
    h.globals.setWindowSize(WINDOW.width, WINDOW.height);
    await flushLayer();
    expect(h.placement(tabId), "前提：webview 跟着变窄了").toMatchObject({ width: HOST.width - 40 });

    const started = Date.now();
    const { payload } = await h.run(tabId, "browser_click", { x: 100, y: 200 });
    const took = Date.now() - started;

    expect(payload.code).toBe("browser_screenshot_required");
    expect(took, `可见标签上等了 ${took}ms 才报错；不该白等到 1 秒上限`).toBeLessThan(500);
  });
});

describe("parked 不记录收起动画中途的尺寸", () => {
  /** 右栏收起动画：宿主宽度一帧帧变小，最后宿主隐藏（量不出尺寸）；每改一次宿主就触发常驻层重量一次。 */
  async function collapse(widths: number[], settleFirst = false) {
    const h = await harness();
    const tabId = userTab(USER_URL, 7);
    await flushLayer();
    expect(h.placement(tabId), "前提：标签就在右栏里").toMatchObject({ inViewport: true, width: HOST.width });
    // 先在右栏里停稳（真实计时），这个标签记下右栏的尺寸
    if (settleFirst) await new Promise(resolve => setTimeout(resolve, VISIBLE_SIZE_SETTLE_MS + 60));
    for (const width of widths) {
      h.host.rect = { ...HOST, left: HOST.left + HOST.width - width, width };
      h.globals.setWindowSize(WINDOW.width, WINDOW.height);
      await flushLayer();
    }
    // 收起完成：宿主隐藏，量出来是 0×0，常驻层把这个标签移出窗口保活
    h.host.rect = { ...HOST, width: 0, height: 0 };
    h.globals.setWindowSize(WINDOW.width, WINDOW.height);
    await flushLayer();
    const placement = h.placement(tabId);
    expect(placement, "前提：收起后这个标签停在窗口外").toMatchObject({ inViewport: false });
    return placement!;
  }

  // parked 沿用的是侧栏里停稳之后的尺寸，收起动画中途的尺寸（窄到不足 1 像素）记不进去。
  // 这两条展开后立刻收起、从没停稳过，所以收起后 parked 是 1280×720。
  it.each([[[400, 120, 0.5]], [[400, 280, 0.5]]])("宿主宽度 %j → 隐藏：没停稳过，parked 是 1280×720，不受动画中途尺寸影响", async (widths) => {
    const placement = await collapse(widths);

    expect({ width: placement.width, height: placement.height }).toEqual(ARMED_SIZE);
  });

  it.each([[[400, 120, 0.5]], [[400, 280, 0.5]]])("先在右栏停稳，宿主宽度 %j → 隐藏：parked 沿用收起前停稳的右栏尺寸，不受动画中途尺寸影响", async (widths) => {
    const placement = await collapse(widths, true);

    expect({ width: placement.width, height: placement.height }).toEqual(SIDE_SIZE);
  });
});
