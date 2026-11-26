import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import tailwindcss from "@tailwindcss/vite";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
let buildRoot = "";
let rendererPath = "";
let mainPath = "";
let fixtureServer: Server;
let fixtureOrigin = "";

async function buildHarness(): Promise<void> {
  buildRoot = await mkdtemp(join(tmpdir(), "ftai-browser-e2e-"));
  const rendererOut = join(buildRoot, "renderer");
  rendererPath = join(rendererOut, "index.html");
  mainPath = join(buildRoot, "main.mjs");
  // 测试页单独构建：只挂产品 React 浏览器与标签栏，不连接账号或宿主业务
  await viteBuild({
    configFile: false,
    root: join(repositoryRoot, "tests/e2e"),
    // 测试页经 file:// 加载，资源必须相对 index.html 解析
    base: "./",
    plugins: [tailwindcss(), {
      // 局部夹具不打开文件，面板模块静态引用的 PDF 资源在此不启动读取或 worker。
      name: "browser-fixture-unused-pdf",
      resolveId(id) { if (id === "virtual:pdfjs-assets") return "\0browser-fixture-unused-pdf"; },
      load(id) { if (id === "\0browser-fixture-unused-pdf") return 'export const workerSource = ""; export const binaryData = {}'; },
    }],
    resolve: {
      alias: {
        "@": join(repositoryRoot, "packages/client/app/src/client"),
        "@shared": join(repositoryRoot, "packages/shared"),
      },
    },
    define: { "process.env.NODE_ENV": '"production"', __APP_VERSION__: JSON.stringify("e2e"), __FTAI_BROWSER_EXTENSION__: "false", __FTAI_BROWSER_CHANNEL__: '"dev"', __FTAI_BASE_URL__: '"https://ftai.chat"', __FTAI_SENTRY_DSN__: '""', __FTAI_UPDATE_FEED_URL__: '""' },
    logLevel: "warn",
    build: {
      outDir: rendererOut,
      emptyOutDir: true,
      rollupOptions: {
        input: join(repositoryRoot, "tests/e2e/index.html"),
      },
    },
  });
  await esbuild({
    entryPoints: [join(repositoryRoot, "tests/e2e/browser-electron-main.ts")],
    outfile: mainPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron"],
  });
}

/**
 * 暗色主题用例的测试页，只在背景声明上不同。正文都贴在左上角，
 * 取色点落在右下角的空白处，看到的就是页面画布本身的颜色。
 */
const themeFixturePages: Record<string, { head: string; body: string }> = {
  "/theme/no-background": { head: "", body: "<p>no background</p>" },
  "/theme/scheme-dark": {
    head: '<meta name="color-scheme" content="dark">',
    body: "<p>scheme dark</p>",
  },
  // body 只有一行字那么高：背景能铺满整个画布，靠的是 body 背景向画布传递的规则
  "/theme/body-background": {
    head: "<style>body { margin: 0; background: rgb(240, 0, 240); }</style>",
    body: "<p>body background</p>",
  },
};

async function startFixtureServer(): Promise<void> {
  fixtureServer = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname === "/fail") {
      response.destroy();
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    const themePage = themeFixturePages[pathname];
    if (themePage) {
      response.end(`<!doctype html><html><head><title>Theme Fixture</title>${themePage.head}</head><body>${themePage.body}</body></html>`);
      return;
    }
    const title = pathname === "/popup" ? "Popup Fixture" : "Browser Fixture";
    response.end(`<!doctype html>
      <html>
        <head>
          <title>${title}</title>
          <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'><text y='.9em'>F</text></svg>">
        </head>
        <body>
          <h1 id="page-title">${title}</h1>
          <a id="context-link" href="${fixtureOrigin}/linked">Context link</a>
          <a id="popup-link" href="${fixtureOrigin}/popup" target="_blank">Popup link</a>
          <p id="search-text">needle alpha needle omega</p>
          <input id="editable" value="editable text">
          <script>document.cookie = "ftai_browser_e2e=shared; SameSite=Lax";</script>
        </body>
      </html>`);
  });
  await new Promise<void>((resolveListen, reject) => {
    fixtureServer.once("error", reject);
    fixtureServer.listen(0, "localhost", () => {
      const address = fixtureServer.address();
      if (!address || typeof address === "string") {
        reject(new Error("browser_fixture_address_missing"));
        return;
      }
      fixtureOrigin = `http://localhost:${address.port}`;
      resolveListen();
    });
  });
}

async function launchBrowserApp(initialPath = "/page", existingUserDataPath?: string, enableMenu = false): Promise<{
  app: ElectronApplication;
  page: Page;
  userDataPath: string;
}> {
  const userDataPath = existingUserDataPath
    ?? await mkdtemp(join(tmpdir(), "ftai-browser-profile-"));
  const appInstance = await electron.launch({
    args: [mainPath],
    cwd: repositoryRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      FTAI_BROWSER_ENABLED: "true",
      FTAI_BROWSER_E2E_RENDERER_PATH: rendererPath,
      FTAI_BROWSER_E2E_PRELOAD_PATH: join(repositoryRoot, "dist-electron/preload/index.cjs"),
      FTAI_BROWSER_E2E_USER_DATA_PATH: userDataPath,
      FTAI_BROWSER_E2E_INITIAL_URL: `${fixtureOrigin}${initialPath}`,
      FTAI_BROWSER_E2E_HEADLESS: "true",
      FTAI_BROWSER_E2E_ENABLE_MENU: enableMenu ? "true" : "false",
    },
  });
  const page = await appInstance.firstWindow();
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning" && /react:browser-runtime/.test(message.text())) {
      process.stderr.write(`[browser-e2e:renderer] ${message.text()}\n`);
    }
  });
  page.on("pageerror", (error) => {
    process.stderr.write(`[browser-e2e:pageerror] ${error.message}\n`);
  });
  // firstWindow 拿到的窗口可能还停在 loadFile 之前的空白文档上，它的 domcontentloaded 早已触发；
  // 要等导航到测试页本身，否则检查时测试页还没挂载
  await page.waitForURL((url) => url.protocol === "file:", { waitUntil: "domcontentloaded" });
  const browserPanel = page.locator("[data-browser-panel]:visible");
  await browserPanel.waitFor({ state: "visible" });
  if (await browserPanel.count() === 0) {
    throw new Error(`browser_harness_not_mounted url=${page.url()} html=${await page.content()}`);
  }
  await expect(browserPanel).toBeVisible();
  await expect(page.locator("[data-e2e-tab-count]")).toHaveText("1");
  await waitForGuestUrl(appInstance, `${fixtureOrigin}${initialPath}`);
  return { app: appInstance, page, userDataPath };
}

async function guestSnapshots(appInstance: ElectronApplication): Promise<Array<{
  id: number;
  url: string;
  cookie: string;
  title: string;
}>> {
  return appInstance.evaluate(async ({ webContents }) => {
    const guests = webContents.getAllWebContents().filter((contents) => contents.getType() === "webview" && !contents.isDestroyed() && !contents.isCrashed());
    // 换代期间旧 WebContents 可能已退出而尚未从 Electron 枚举移除；只采集仍能读取的实例。
    const settled = await Promise.allSettled(guests.map(async (guest) => ({
      id: guest.id,
      url: guest.getURL(),
      cookie: await guest.executeJavaScript("document.cookie"),
      title: guest.getTitle(),
    })));
    return settled.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  });
}

/**
 * 在线联想的外发次数。这是测试专用读数：preload 只放行契约登记的通道，
 * 所以由 browser-electron-main.ts 挂在主进程全局上，经 electronApp.evaluate 读取。
 */
async function suggestionCount(appInstance: ElectronApplication): Promise<number> {
  return appInstance.evaluate(() => {
    const read = (globalThis as { __ftaiE2ESuggestionCount?: () => number }).__ftaiE2ESuggestionCount;
    if (!read) throw new Error("browser_e2e_suggestion_count_missing");
    return read();
  });
}

async function waitForGuestUrl(appInstance: ElectronApplication, url: string): Promise<void> {
  await expect.poll(async () => (
    (await guestSnapshots(appInstance)).some((guest) => guest.url === url)
  )).toBe(true);
}

async function clickGuestSelector(
  appInstance: ElectronApplication,
  selector: string,
  button: "left" | "middle" | "right",
  modifiers: Array<"control" | "meta"> = [],
): Promise<{ x: number; y: number }> {
  return appInstance.evaluate(async ({ webContents }, input) => {
    const guest = webContents.getAllWebContents().find((contents) => (
      contents.getType() === "webview" && contents.getURL().endsWith("/page")
    ));
    if (!guest) throw new Error("browser_guest_missing");
    const point = await guest.executeJavaScript(`(() => {
      const element = document.querySelector(${JSON.stringify(input.selector)});
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()`);
    if (!point) throw new Error("browser_guest_target_missing");
    guest.sendInputEvent({
      type: "mouseMove",
      x: point.x,
      y: point.y,
      modifiers: input.modifiers,
    });
    guest.sendInputEvent({
      type: "mouseDown",
      x: point.x,
      y: point.y,
      button: input.button,
      clickCount: 1,
      modifiers: input.modifiers,
    });
    guest.sendInputEvent({
      type: "mouseUp",
      x: point.x,
      y: point.y,
      button: input.button,
      clickCount: 1,
      modifiers: input.modifiers,
    });
    return point as { x: number; y: number };
  }, { selector, button, modifiers });
}

/**
 * 把像素归成几档颜色再比较。截图会经过色彩管理，同一个颜色读回来会差十几个单位
 * （rgb(240,0,240) 实测读回 240,19,240），逐值比较会很脆。
 */
function pixelTone([red, green, blue, alpha]: number[]): string {
  if (alpha === 0) return "transparent";
  if (red > 230 && green > 230 && blue > 230) return "white";
  if (red < 40 && green < 40 && blue < 40) return "dark";
  if (red > 200 && green < 60 && blue > 200) return "magenta";
  return `other(${red},${green},${blue},${alpha})`;
}

/**
 * 取网页区域右下角附近的一个像素，返回两份颜色：
 * visible 取自宿主窗口，就是用户实际看到的；guest 取自 Guest 自己的画面，Agent 截图拿的就是这份。
 */
async function sampleGuestCorner(
  appInstance: ElectronApplication,
  page: Page,
): Promise<{ visible: string; guest: string }> {
  const rect = await page.locator("webview").evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height };
  });
  const pixels = await appInstance.evaluate(async ({ BrowserWindow, webContents }, bounds) => {
    const inset = 12;
    const guestX = Math.round(bounds.width - inset);
    const guestY = Math.round(bounds.height - inset);
    const host = BrowserWindow.getAllWindows()[0];
    const guest = webContents.getAllWebContents().find((contents) => contents.getType() === "webview");
    if (!host || !guest) throw new Error("browser_guest_missing");
    const visible = await host.webContents.capturePage({
      x: Math.round(bounds.left) + guestX,
      y: Math.round(bounds.top) + guestY,
      width: 1,
      height: 1,
    });
    const own = await guest.capturePage({ x: guestX, y: guestY, width: 1, height: 1 });
    // toBitmap 是 BGRA，这里翻成 RGBA
    const rgba = (bitmap: Buffer) => [bitmap[2], bitmap[1], bitmap[0], bitmap[3]];
    return { visible: rgba(visible.toBitmap()), guest: rgba(own.toBitmap()) };
  }, rect);
  return { visible: pixelTone(pixels.visible), guest: pixelTone(pixels.guest) };
}

async function loadGuestUrl(appInstance: ElectronApplication, url: string): Promise<void> {
  await appInstance.evaluate(async ({ webContents }, target) => {
    const guest = webContents.getAllWebContents().find((contents) => contents.getType() === "webview");
    if (!guest) throw new Error("browser_guest_missing");
    await guest.loadURL(target);
  }, url);
  await waitForGuestUrl(appInstance, url);
}

test.beforeAll(async () => {
  await buildHarness();
  await startFixtureServer();
});

test.afterAll(async () => {
  await new Promise<void>((resolveClose) => fixtureServer ? fixtureServer.close(() => resolveClose()) : resolveClose());
  if (buildRoot) await rm(buildRoot, { recursive: true, force: true });
});

test("真实 Guest 支持 Find、链接手势和 target=_blank 侧栏开页", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    const firstTab = page.locator('[role="tab"][id^="panel-tab-"]').first();
    await page.locator("[data-browser-address]:visible").focus();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
    await expect(page.locator("[data-browser-find]")).toBeVisible();
    await page.locator("[data-browser-find-input]").fill("needle");
    await expect(page.locator("[data-browser-find]")).toContainText("1/2");
    await page.getByRole("button", { name: "关闭查找", exact: true }).click();

    await clickGuestSelector(app, "#context-link", "middle");
    await expect(page.locator("[data-e2e-tab-count]")).toHaveText("2");
    await expect(firstTab).toHaveAttribute("aria-selected", "true");

    await clickGuestSelector(
      app,
      "#context-link",
      "left",
      [process.platform === "darwin" ? "meta" : "control"],
    );
    await expect(page.locator("[data-e2e-tab-count]")).toHaveText("3");
    await expect(firstTab).toHaveAttribute("aria-selected", "true");

    await app.evaluate(async ({ webContents }) => {
      const guest = webContents.getAllWebContents().find((contents) => (
        contents.getType() === "webview" && contents.getURL().endsWith("/page")
      ));
      if (!guest) throw new Error("browser_guest_missing");
      await guest.executeJavaScript("document.querySelector('#popup-link').click()", true);
    });
    await expect(page.locator("[data-e2e-tab-count]")).toHaveText("4");
    await waitForGuestUrl(app, `${fixtureOrigin}/popup`);
  } finally {
    await app.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

test("同一 partition 跨标签共享 Cookie，Guest crash 后自动重建并恢复地址", async () => {
  const launched = await launchBrowserApp();
  let currentApp: ElectronApplication | null = launched.app;
  const { page, userDataPath } = launched;
  try {
    await currentApp.evaluate(async ({ webContents }) => {
      const guest = webContents.getAllWebContents().find((contents) => contents.getType() === "webview");
      if (!guest) throw new Error("browser_guest_missing");
      await guest.executeJavaScript("document.querySelector('#popup-link').click()", true);
    });
    await expect(page.locator("[data-e2e-tab-count]")).toHaveText("2");
    await waitForGuestUrl(currentApp, `${fixtureOrigin}/popup`);
    await expect.poll(async () => (
      (await guestSnapshots(currentApp!)).filter((guest) => guest.cookie.includes("ftai_browser_e2e=shared")).length
    )).toBe(2);

    const before = await guestSnapshots(currentApp);
    const popupBefore = before.find((guest) => guest.url.endsWith("/popup"));
    expect(popupBefore).toBeDefined();
    await currentApp.evaluate(({ webContents }, guestId) => {
      const guest = webContents.fromId(guestId);
      if (!guest) throw new Error("browser_guest_missing");
      guest.forcefullyCrashRenderer();
    }, popupBefore!.id);

    // 以 Guest 换代与恢复地址为准判断恢复完成。

    await expect.poll(async () => {
      const popup = await currentApp!.evaluate(({ webContents }) => webContents.getAllWebContents().filter(guest => guest.getType() === 'webview' && !guest.isDestroyed() && !guest.isCrashed()).map(guest => ({ id: guest.id, url: guest.getURL() })).find(guest => guest.url.endsWith('/popup')));
      return Boolean(popup && popup.id !== popupBefore!.id);
    }).toBe(true).catch(async error => {
      console.log('navigation restore diagnostics', await currentApp!.evaluate(({ webContents }) => webContents.getAllWebContents().filter(guest => guest.getType() === 'webview').map(guest => ({ id: guest.id, url: guest.getURL(), loading: guest.isLoadingMainFrame(), crashed: guest.isCrashed(), index: guest.navigationHistory.getActiveIndex(), entries: guest.navigationHistory.getAllEntries() }))));
      console.log('browser renderer diagnostics', await page.evaluate(() => (window as any).__ftaiBrowserE2E.diagnostics()));
      throw error;
    });

    await expect(page.locator("[data-browser-failure]")).toBeHidden();

    await currentApp.close();
    currentApp = null;
    const relaunched = await launchBrowserApp("/page", userDataPath);
    currentApp = relaunched.app;
    await expect.poll(async () => (
      (await guestSnapshots(currentApp!)).some((guest) => (
        guest.cookie.includes("ftai_browser_e2e=shared")
      ))
    )).toBe(true);
  } finally {
    await currentApp?.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

test("网络错误展示原因与地址，favicon 加载失败回退默认图标", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    await page.evaluate(() => {
      const api = (window as typeof window & {
        __ftaiBrowserE2E?: { setActiveFavicon: (url: string) => void };
      }).__ftaiBrowserE2E;
      if (!api) throw new Error("browser_e2e_api_missing");
      api.setActiveFavicon("http://localhost:65534/unavailable-favicon.ico");
    });
    await expect(page.locator('[role="tab"] img')).toHaveCount(0);
    await expect(page.locator('[role="tab"] .tabler-icon-world-map')).toBeVisible();

    const address = page.locator("[data-browser-address]");
    // 地址栏聚焦时才把展示值从主机名展开成完整 URL，而这次写入要等 React 提交才落到
    // DOM。fill 的「全选 + 插入」是瞬时的，撞上那次写入就会丢掉选区，把新地址拼在
    // 旧地址后面。先点开、等展开落地再填，避免测出来的是渲染时序而不是浏览器行为。
    await address.click();
    await expect(address).toHaveValue(`${fixtureOrigin}/page`);
    await address.fill(`${fixtureOrigin}/fail`);
    await expect(address).toHaveValue(`${fixtureOrigin}/fail`);
    await address.press("Enter");
    await expect(page.locator("[data-browser-failure]")).toBeVisible();
    await expect(page.locator("[data-browser-failure-reason]")).toContainText("ERR_EMPTY_RESPONSE");
    await expect(page.locator("[data-browser-failure-address]")).toContainText(`${fixtureOrigin}/fail`);
  } finally {
    await app.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

test("无法解析的协议失败后，地址栏与刷新都停在失败地址而不是上一页", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    const blocked = "javascript:alert(1)";
    const address = page.locator("[data-browser-address]");
    await address.click();
    await expect(address).toHaveValue(`${fixtureOrigin}/page`);
    await address.fill(blocked);
    await address.press("Enter");
    await expect(page.locator("[data-browser-failure]")).toBeVisible();
    await expect(page.locator("[data-browser-failure-address]")).toContainText(blocked);
    // 失焦这一下最容易回退：地址栏若读 tab.url，就会把输入盖成上一个页面的地址
    await address.press("Escape");
    await expect(address).toHaveValue(blocked);
    // Guest 里装的仍是上一页，刷新必须重试这个地址，不能把上一页翻出来
    await page.locator("[data-browser-failure]").getByRole("button", { name: "重新加载", exact: true }).click();
    await expect(page.locator("[data-browser-failure]")).toBeVisible();
    await expect(page.locator("[data-browser-failure-address]")).toContainText(blocked);
    await expect(address).toHaveValue(blocked);
    // 危险地址不能进标签模型，否则会顺着"在外部打开"和访问历史流出去
    expect(await page.evaluate(() => (window as any).__ftaiBrowserE2E.activeTabUrl())).toBe(`${fixtureOrigin}/page`);
    // 换回可打开的地址后错误页撤掉，地址栏恢复正常展示
    await address.click();
    await address.fill(`${fixtureOrigin}/linked`);
    await address.press("Enter");
    await expect(page.locator("[data-browser-failure]")).toHaveCount(0);
    await waitForGuestUrl(app, `${fixtureOrigin}/linked`);
  } finally { await app.close(); await rm(userDataPath, { recursive: true, force: true }); }
});

test("地址栏后缀补全、退格、原始动作和中文输入法在真实 Guest 上工作", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    const target = `${fixtureOrigin}/linked`;
    await page.evaluate(async (url) => {
      for (let i = 0; i < 12; i++) await window.electronAPI!.invoke("ftai_browser_visit_record", { url, transition: "typed" });
      await window.electronAPI!.invoke("ftai_browser_visit_annotate", { url, title: "Local Guide" });
    }, target);
    const address = page.locator("[data-browser-address]");
    // 补全按 Firefox 的「补到下一个斜杠」规则：输入还没越过斜杠时只补出源站，
    // 斜杠之后的内容留给用户决定，这一轮也不挂页面标题（补出来的地址未必是那一页）。
    const completion = target.replace("http://", "");
    const originCompletion = `${new URL(target).host}/`;
    await address.click();
    await expect(address).toHaveValue(`${fixtureOrigin}/page`);
    await address.fill("");
    await address.pressSequentially("loc");
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(() => address.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([3, originCompletion.length]);
    // 在补全选中状态下接着键入：命中目标不变、补全文本也不变，这一轮仍必须重新下发并前移选区。
    await address.press("a");
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(() => address.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([4, originCompletion.length]);
    await expect(page.locator('[role="option"][data-highlighted]')).toHaveAttribute("data-suggestion-id", "autofill");
    await address.press("Backspace");
    await expect(address).toHaveValue("loca");
    await expect(page.locator('[role="option"][data-highlighted]')).toHaveAttribute("data-suggestion-id", "original");
    // 撤销只压制这一次；紧接着键入的字符必须能重新补全，不必先清空输入框。
    await address.press("l");
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(() => address.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([5, originCompletion.length]);
    // 输入越过斜杠后补全覆盖整个地址，首行换成那条历史记录并带上页面标题。
    await address.fill("");
    await address.pressSequentially(completion.slice(0, -1));
    await expect(address).toHaveValue(completion);
    await expect.poll(() => address.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([completion.length - 1, completion.length]);
    await expect(page.locator('[role="option"][data-highlighted]')).toContainText("Local Guide");
    // 首行带着补全时，第一次 Esc 只撤掉补全，第二次才收起列表。
    await address.press("Escape");
    await expect(address).toHaveValue(completion.slice(0, -1));
    await expect(page.locator("[data-browser-suggestions]")).toHaveCount(1);
    await address.press("Escape");
    await expect(page.locator("[data-browser-suggestions]")).toHaveCount(0);

    // 真实组合态只能由 CDP 的输入法接口造出来：手工派发的 composition 事件不经过 Blink 的组合区间，
    // 测不到「改写输入框会打断组合」这一层，而这正是组合期补全最容易坏的地方。
    const cdp = await app.context().newCDPSession(page);
    const compose = (text: string) => cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    const commit = (text: string) => cdp.send("Input.insertText", { text });
    const selection = () => address.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]);
    const highlighted = page.locator('[role="option"][data-highlighted]');
    const typedSuffix = (typed: string) => originCompletion.slice(typed.replace(/\s/g, "").length);

    // 组合期敲下第一个字母就补全：后缀是输入框里的真实文本并处于选中态，首行是补全出来的地址。
    await address.fill("");
    await compose("l");
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(selection).toEqual([1, originCompletion.length]);
    await expect(highlighted).toHaveAttribute("data-suggestion-id", "autofill");
    // Apple 拼音把 `loc` 记成 `l oc`：按折叠空格后的串匹配和查询，显示保留原样，后缀接在后面。
    await compose("l oc");
    await expect(address).toHaveValue(`l oc${typedSuffix("l oc")}`);
    await expect.poll(selection).toEqual([4, 4 + typedSuffix("l oc").length]);
    await expect(highlighted).toHaveAttribute("data-suggestion-id", "autofill");
    await expect(page.locator('[data-suggestion-id="original"]')).toContainText("loc");
    // 组合期的回车只归输入法选词：不能顺手导航，也不能打乱预编辑串与后缀。
    await address.press("Enter");
    await expect(address).toHaveValue(`l oc${typedSuffix("l oc")}`);
    expect(await page.evaluate(() => (window as any).__ftaiBrowserE2E.activeTabUrl())).toBe(`${fixtureOrigin}/page`);
    // 上屏后补全不消失：上屏文本 + 选中的后缀，首行仍是补全地址；稍后的回声 input 也不能把它关掉。
    await commit("loc");
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(selection).toEqual([3, originCompletion.length]);
    await expect(highlighted).toHaveAttribute("data-suggestion-id", "autofill");
    await page.waitForTimeout(300);
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(selection).toEqual([3, originCompletion.length]);
    // 带着选中的后缀开始新组合：输入法替换掉旧后缀，按「组合前前缀 + 预编辑串」重新补全。
    await compose("a");
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(selection).toEqual([4, originCompletion.length]);
    // Esc 撤回组合：回到组合前的前缀，不留后缀残尾，也不再补全。
    await compose("");
    await expect(address).toHaveValue("loc");
    await expect.poll(selection).toEqual([3, 3]);
    // 光标在中间开始组合属于中间编辑：组合期和上屏后都不补全。
    await address.fill("xyz");
    await address.evaluate((el: HTMLInputElement) => el.setSelectionRange(1, 1));
    await compose("l");
    await expect(address).toHaveValue("xlyz");
    await commit("l");
    await expect(address).toHaveValue("xlyz");
    await expect.poll(selection).toEqual([2, 2]);
    // 上屏汉字匹配不上任何地址：只出推荐，没有后缀。
    await address.fill("");
    await compose("ben di");
    await commit("本地");
    await expect(address).toHaveValue("本地");
    await expect(page.locator('[data-suggestion-id="original"]')).toContainText("本地");

    await address.fill("");
    // 回到新的编辑会话，退格抑制规则不会跨会话残留。
    await address.press("Escape");
    await address.press("Escape");
    await address.click();
    await address.fill("");
    await address.pressSequentially(completion.slice(0, -1));
    await expect(address).toHaveValue(completion);
    await address.press("Enter");
    await waitForGuestUrl(app, target);
  } finally { await app.close(); await rm(userDataPath, { recursive: true, force: true }); }
});

test("悬停推荐项不影响补全与选中项，组合期点击推荐项直接打开", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    const target = `${fixtureOrigin}/linked`;
    await page.evaluate(async (url) => {
      for (let i = 0; i < 12; i++) await window.electronAPI!.invoke("ftai_browser_visit_record", { url, transition: "typed" });
      await window.electronAPI!.invoke("ftai_browser_visit_annotate", { url, title: "Local Guide" });
    }, target);
    const address = page.locator("[data-browser-address]");
    const originCompletion = `${new URL(target).host}/`;
    const cdp = await app.context().newCDPSession(page);
    const compose = (text: string) => cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    const selection = () => address.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]);
    const highlighted = page.locator('[role="option"][data-highlighted]');
    const guide = page.locator('[role="option"]', { hasText: "Local Guide" });
    const background = (row: typeof guide) => row.evaluate((el) => getComputedStyle(el).backgroundColor);
    const transparent = "rgba(0, 0, 0, 0)";

    // 英文直接键入：鼠标移到其他行只给那一行加浅色悬停底，输入框里的补全与深色选中行都不动。
    await address.click();
    await address.fill("");
    await address.pressSequentially("loc");
    await expect(address).toHaveValue(originCompletion);
    await expect(highlighted).toHaveAttribute("data-suggestion-id", "autofill");
    await guide.hover();
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(selection).toEqual([3, originCompletion.length]);
    await expect(highlighted).toHaveAttribute("data-suggestion-id", "autofill");
    const selectedBackground = await background(highlighted);
    const hoverBackground = await background(guide);
    expect(hoverBackground).not.toBe(transparent);
    expect(hoverBackground).not.toBe(selectedBackground);
    // 移出列表：浅色悬停底消失，深色选中行保留。
    await page.mouse.move(0, 0);
    await expect.poll(() => background(guide)).toBe(transparent);
    await expect(highlighted).toHaveAttribute("data-suggestion-id", "autofill");
    // 鼠标停在别的行上按回车，打开的仍是选中的补全地址。
    await guide.hover();
    await address.press("Enter");
    await waitForGuestUrl(app, `${fixtureOrigin}/`);

    // 组合期悬停同样不动补全；之后继续组合不能出现「假上屏」的残字，撤回后也不留残尾。
    await address.click();
    await address.fill("");
    await compose("l");
    await expect(address).toHaveValue(originCompletion);
    await guide.hover();
    await expect(address).toHaveValue(originCompletion);
    await expect.poll(selection).toEqual([1, originCompletion.length]);
    await expect(highlighted).toHaveAttribute("data-suggestion-id", "autofill");
    await compose("l o");
    await expect(address).toHaveValue(`l o${originCompletion.slice(2)}`);
    await expect.poll(selection).toEqual([3, 3 + originCompletion.length - 2]);
    await compose("");
    await expect(address).toHaveValue("");
    // 组合期点击推荐项直接打开该项。
    await compose("l");
    await expect(address).toHaveValue(originCompletion);
    await guide.click();
    await waitForGuestUrl(app, target);
  } finally { await app.close(); await rm(userDataPath, { recursive: true, force: true }); }
});

test("方向键切换推荐项时回填地址栏，首项始终是补全，Esc 逐级回退", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    const target = `${fixtureOrigin}/linked`;
    await page.evaluate(async ({ url, search }) => {
      for (let i = 0; i < 12; i++) await window.electronAPI!.invoke("ftai_browser_visit_record", { url, transition: "typed" });
      await window.electronAPI!.invoke("ftai_browser_visit_annotate", { url, title: "Local Guide" });
      for (let i = 0; i < 3; i++) await window.electronAPI!.invoke("ftai_browser_visit_record", { url: search, transition: "typed" });
    }, { url: target, search: `https://www.bing.com/search?q=${encodeURIComponent("local news")}` });
    const address = page.locator("[data-browser-address]");
    const originCompletion = `${new URL(target).host}/`;
    const selection = () => address.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]);
    const highlighted = page.locator('[role="option"][data-highlighted]');
    const suggestions = page.locator("[data-browser-suggestions]");
    // 每一行应回填的内容：原始输入行回填敲的文本，网页/标签行回填带协议的完整地址（候选 id 里就是它），搜索词行回填搜索词。
    const expectFilled = async (typed: string) => {
      const id = await highlighted.getAttribute("data-suggestion-id");
      const expected = id === "original"
        ? typed
        : id?.startsWith("url:") ? id.slice(4) : (await highlighted.locator("p").first().innerText()).trim();
      await expect(address).toHaveValue(expected);
      await expect.poll(selection).toEqual([expected.length, expected.length]);
    };
    const expectAutofill = async (typed: string) => {
      await expect(address).toHaveValue(originCompletion);
      await expect.poll(selection).toEqual([typed.length, originCompletion.length]);
      await expect(highlighted).toHaveAttribute("data-suggestion-id", "autofill");
    };

    await address.click();
    await address.fill("");
    await address.pressSequentially("loc");
    await expectAutofill("loc");
    await expect(page.locator('[data-suggestion-kind="query"]')).toContainText("local news");
    const rows = await page.locator('[role="option"]').count();
    expect(rows).toBeGreaterThanOrEqual(4);
    // 逐行往下：地址栏跟着切成每一行对应的内容，光标在末尾。
    for (let index = 1; index < rows; index++) {
      await address.press("ArrowDown");
      await expect(highlighted).toHaveAttribute("data-suggestion-id", await page.locator('[role="option"]').nth(index).getAttribute("data-suggestion-id") ?? "");
      await expectFilled("loc");
    }
    // 列表循环：最后一项按 ↓ 回到第一项（恢复补全形态），第一项按 ↑ 跳到最后一项。
    const lastId = await page.locator('[role="option"]').nth(rows - 1).getAttribute("data-suggestion-id");
    await address.press("ArrowDown");
    await expectAutofill("loc");
    await address.press("ArrowUp");
    await expect(highlighted).toHaveAttribute("data-suggestion-id", lastId ?? "");
    await expectFilled("loc");
    // 一路回到第一项：始终恢复成补全形态，不是完整地址。
    for (let index = rows - 2; index >= 0; index--) await address.press("ArrowUp");
    await expectAutofill("loc");

    // Esc：在其他项时回到第一项（补全）；在第一项时撤掉补全、列表保留；再按收起列表。
    await address.press("ArrowDown");
    await address.press("ArrowDown");
    await expectFilled("loc");
    await address.press("Escape");
    await expectAutofill("loc");
    await address.press("Escape");
    await expect(address).toHaveValue("loc");
    await expect.poll(selection).toEqual([3, 3]);
    await expect(suggestions).toHaveCount(1);
    await address.press("Escape");
    await expect(suggestions).toHaveCount(0);

    // 切到网页行后继续键入：在显示出来的地址上接着编辑，并按新内容重新查询。
    await address.fill("");
    await address.pressSequentially("loc");
    await expectAutofill("loc");
    const guideIndex = await page.locator('[role="option"]').evaluateAll(
      (options, url) => options.findIndex((option) => option.getAttribute("data-suggestion-id") === `url:${url}`),
      target,
    );
    expect(guideIndex).toBeGreaterThan(0);
    for (let index = 0; index < guideIndex; index++) await address.press("ArrowDown");
    await expect(address).toHaveValue(target);
    await address.press("/");
    await expect(address).toHaveValue(`${target}/`);
    await expect(page.locator('[data-suggestion-id="original"]')).toContainText(`${target}/`);

    // 选中网页行后回车打开的就是那一行。
    await address.fill("");
    await address.pressSequentially("loc");
    await expectAutofill("loc");
    for (let index = 0; index < guideIndex; index++) await address.press("ArrowDown");
    await expect(address).toHaveValue(target);
    await address.press("Enter");
    await waitForGuestUrl(app, target);
  } finally { await app.close(); await rm(userDataPath, { recursive: true, force: true }); }
});

test("逐字符输入时候选原地收敛，不会先塌缩成一条再重建", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    // 两个词都命中 "vue"，但只有一个能继续命中 "vue r"，收敛过程才有可观察的差别。
    await page.evaluate(async () => {
      for (const term of ["vue router", "vuex store"]) {
        const url = `https://www.bing.com/search?q=${encodeURIComponent(term)}`;
        for (let i = 0; i < 3; i++) await window.electronAPI!.invoke("ftai_browser_visit_record", { url, transition: "typed" });
      }
    });
    const address = page.locator("[data-browser-address]");
    await address.click();
    await address.fill("vue");
    await expect(page.locator('[role="option"]')).toHaveCount(3);
    // 观察候选增删：清空历史再等异步结果重建，会留下只剩原词的那一帧。
    await page.evaluate(() => {
      const panel = document.querySelector("[data-browser-suggestions]")!;
      const state = window as unknown as { __counts: number[]; __observer: MutationObserver };
      state.__counts = [];
      state.__observer = new MutationObserver(() => state.__counts.push(panel.querySelectorAll('[role="option"]').length));
      state.__observer.observe(panel, { childList: true, subtree: true });
    });
    await address.pressSequentially(" r", { delay: 80 });
    await expect(page.locator('[role="option"]')).toHaveCount(2);
    const counts = await page.evaluate(() => {
      const state = window as unknown as { __counts: number[]; __observer: MutationObserver };
      state.__observer.disconnect();
      return state.__counts;
    });
    expect(counts.filter((count) => count <= 1)).toEqual([]);
  } finally { await app.close(); await rm(userDataPath, { recursive: true, force: true }); }
});

test("地址建议支持切换标签、删除、窄面板和即时语言切换", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    await page.evaluate(async (url) => {
      const api = (window as any).__ftaiBrowserE2E;
      await api.setLocale("zh-CN");
      api.openTab(url);
    }, `${fixtureOrigin}/popup`);
    await expect(page.locator("[data-e2e-tab-count]")).toHaveText("2");
    await waitForGuestUrl(app, `${fixtureOrigin}/popup`);
    const address = page.locator("[data-browser-address]:visible");
    await address.click();
    await address.fill("Browser Fixture");
    await expect(page.locator('[data-suggestion-kind="tab"]')).toContainText("切换到标签");
    await page.locator('[data-suggestion-kind="tab"]').click();
    await expect(page.locator("[data-e2e-tab-count]")).toHaveText("2");
    await address.click();
    await expect(address).toHaveValue(`${fixtureOrigin}/page`);
    await address.fill("Popup");
    await expect(page.locator('[data-suggestion-kind="tab"]')).toBeVisible();
    await page.evaluate(async () => { await (window as any).__ftaiBrowserE2E.setLocale("en-US"); });
    await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
    await expect(page.locator('[data-suggestion-kind="tab"]')).toContainText("Switch to tab");
    await page.evaluate(async () => { await (window as any).__ftaiBrowserE2E.setLocale("zh-CN"); });
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.locator('[data-suggestion-kind="tab"]')).toContainText("切换到标签");

    await page.evaluate(async () => {
      await window.electronAPI!.invoke("ftai_browser_visit_record", { url: "https://delete.example/guide", transition: "typed" });
      await window.electronAPI!.invoke("ftai_browser_visit_annotate", { url: "https://delete.example/guide", title: "Delete guide" });
    });
    await address.fill("delete");
    await expect(page.locator('[data-suggestion-kind="history"]')).toContainText("Delete guide");
    await page.locator('[data-suggestion-kind="history"]').hover();
    await page.locator('[data-suggestion-kind="history"] button').hover();
    // 提示与建议浮层都挂在 body 上，层级搞反时提示会被浮层压住：用中心点命中测试确认它在最上层。
    // 必须取可见气泡本身：`[role="tooltip"]` 是 Radix 挂在气泡内部的 VisuallyHidden 无障碍节点，
    // 只有 1×1 像素，对它做命中测试无论层级对错都会返回它下面的元素，等于什么也没测。
    const tip = page.locator('[data-radix-popper-content-wrapper]:has([role="tooltip"])');
    await expect(tip).toBeVisible();
    // 失败时给出「挡住它的是谁」：只断言布尔值的话，层级、原生合成层、定位偏移都得到同一个 false。
    expect(await tip.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (el.contains(hit)) return "tooltip";
      const name = (node: Element | null) => (node
        ? `${node.tagName.toLowerCase()}.${String((node as HTMLElement).className || "").trim().split(/\s+/).slice(0, 3).join(".")}`
        : "null");
      return {
        hit: name(hit),
        hitParent: name(hit?.parentElement ?? null),
        wrapperZ: getComputedStyle(el).zIndex,
        tipBox: `${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}`,
      };
    })).toBe("tooltip");
    await page.locator('[data-suggestion-kind="history"] button').click();
    await expect(page.locator('[data-suggestion-kind="history"]')).toHaveCount(0);
    await waitForGuestUrl(app, `${fixtureOrigin}/page`);

    // 这里验证网页视口的窄面板；Windows 的原生边框会占外框尺寸，不能把 setSize 的宽度当成 innerWidth。
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(420, 600); });
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(420);
    await address.fill("localhost");
    await expect(page.locator('[data-suggestion-kind="tab"]')).toBeVisible();
    await expect.poll(async () => (await page.locator("[data-browser-suggestions]").boundingBox())!.width).toBeLessThan(420);
    const box = await page.locator("[data-browser-suggestions]").boundingBox();
    expect(box!.width).toBeLessThan(420);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    await page.screenshot({ path: test.info().outputPath("omnibox-light.png") });
    await page.evaluate(() => document.documentElement.classList.add("dark"));
    await page.screenshot({ path: test.info().outputPath("omnibox-dark.png") });
  } finally { await app.close(); await rm(userDataPath, { recursive: true, force: true }); }
});

test("在线联想开关立即生效、本地地址不外发、搜索建议保持显式搜索动作", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    const address = page.locator("[data-browser-address]");
    await address.click();
    await address.fill("vue");
    await expect(page.locator('[data-suggestion-id="original"]')).toBeVisible();
    expect(await suggestionCount(app)).toBe(0);
    await page.evaluate(() => (window as any).__ftaiBrowserE2E.setOnline(true));
    await expect(page.locator('[data-suggestion-kind="online"]')).toHaveCount(3);
    await expect(address).toHaveValue("vue");
    await expect(page.locator('[role="option"][data-highlighted]')).toHaveAttribute("data-suggestion-id", "original");
    await address.press("ArrowDown");
    await expect(page.locator('[role="option"][data-highlighted]')).toContainText("vue.js");
    // 关闭开关必须立即撤销正在高亮的在线候选，不让回车执行过期项。
    await page.evaluate(() => (window as any).__ftaiBrowserE2E.setOnline(false));
    await expect(page.locator('[data-suggestion-kind="online"]')).toHaveCount(0);
    await expect(page.locator('[role="option"][data-highlighted]')).toHaveAttribute("data-suggestion-id", "original");
    await address.fill("localhost:5173");
    const count = await suggestionCount(app);
    await page.evaluate(() => (window as any).__ftaiBrowserE2E.setOnline(true));
    // 直接通过同一 IPC 重验主进程边界，不依赖前端防抖是否触发；主进程 handler 回的是 Result 信封。
    const result = await page.evaluate(() => window.electronAPI!.invoke("ftai_browser_suggestions_query", { tabId: "boundary-check", query: "file:///tmp/private", engine: "bing", locale: "zh-CN" }));
    expect(result).toMatchObject({ ok: true, data: { queries: [] } });
    expect(await suggestionCount(app)).toBe(count);
  } finally { await app.close(); await rm(userDataPath, { recursive: true, force: true }); }
});

test("新建空白标签只自动聚焦地址栏，主动重新聚焦后才展开建议", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    await page.evaluate(() => (window as any).__ftaiBrowserE2E.openActiveTab("about:blank"));

    const address = page.locator("[data-browser-address]").last();
    await expect(address).toBeFocused();
    await expect(address).toHaveValue("");
    await expect(page.locator("[data-browser-suggestions]")).toHaveCount(0);

    // Esc 把焦点交还网页：keydown 里焦点移进新标签的 Guest，紧接着的 keyup 就发给它。Guest 还没提交首个
    // about:blank 导航时，Chromium 把这个按键丢掉、不回确认，Playwright 的 press 会一直等下去（机器忙时才会撞上）。
    // 不用 waitForGuestUrl：它要读 document.cookie，about:blank 上会抛错。
    await expect.poll(() => app.evaluate(({ webContents }) => webContents.getAllWebContents().some((guest) => (
      guest.getType() === "webview" && guest.getURL() === "about:blank" && !guest.isLoading()
    )))).toBe(true);
    await address.press("Escape");
    await address.click();
    await expect(page.locator("[data-browser-suggestions]")).toBeVisible();
    await expect(address).toBeFocused();
  } finally {
    await app.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

test("加号菜单新建浏览器与快捷键一致，真实聚焦地址栏且不展开建议", async () => {
  const { app, page, userDataPath } = await launchBrowserApp("/page", undefined, true);
  try {
    await page.evaluate(() => (window as any).__ftaiBrowserE2E.setLocale("zh-CN"));
    const addButton = page.getByRole("button", { name: "新建标签页", exact: true });
    for (let count = 2; count <= 3; count++) {
      // 左键「＋」直接新建标签页，功能菜单在右键。
      await addButton.click({ button: "right" });
      await page.getByRole("menuitem", { name: "浏览器" }).click();
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(page.locator("[data-e2e-tab-count]")).toHaveText(String(count));

      const address = page.locator("[data-browser-address]:visible");
      await expect(address).toBeFocused();
      await expect(address).toHaveValue("");
      await expect(address).toHaveAttribute("placeholder", "输入网址或搜索内容");
      await expect(page.locator("[data-browser-suggestions]")).toHaveCount(0);
      // 必须从当前键盘焦点输入，locator.fill/press 会代为聚焦而掩盖菜单抢焦点的问题。
      await page.keyboard.type("test");
      await expect(address).toHaveValue("test");
    }

    await page.keyboard.press(process.platform === "darwin" ? "Meta+t" : "Control+t");
    await expect(page.locator("[data-e2e-tab-count]")).toHaveText("4");
    const address = page.locator("[data-browser-address]:visible");
    await expect(address).toBeFocused();
    await expect(address).toHaveValue("");
    await expect(page.locator("[data-browser-suggestions]")).toHaveCount(0);
  } finally {
    await app.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

test("暗色主题下无背景网页显示白底，声明暗色与只设 body 背景的网页保持自己的底色", async () => {
  const { app, page, userDataPath } = await launchBrowserApp("/theme/no-background");
  try {
    // 产品里主题同时切两处：html.dark 管宿主的 CSS，nativeTheme 管网页看到的 prefers-color-scheme
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = "dark";
    });
    await page.evaluate(() => document.documentElement.classList.add("dark"));

    // 页面没画背景：跟普通浏览器一样是白底，不能透出宿主的深色底去配网页默认的黑字
    await expect.poll(() => sampleGuestCorner(app, page))
      .toEqual({ visible: "white", guest: "white" });

    // 页面声明了暗色：由 Chromium 画暗色画布，Guest 自己的画面也是不透明的深色
    await loadGuestUrl(app, `${fixtureOrigin}/theme/scheme-dark`);
    await expect.poll(() => sampleGuestCorner(app, page))
      .toEqual({ visible: "dark", guest: "dark" });

    // 只给 body 设背景：body 的颜色照样铺满画布，底部不露白
    await loadGuestUrl(app, `${fixtureOrigin}/theme/body-background`);
    await expect.poll(() => sampleGuestCorner(app, page))
      .toEqual({ visible: "magenta", guest: "magenta" });
  } finally {
    await app.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

/**
 * Agent 截图的前提：Guest 得落在视口里。
 *
 * `capturePage` 要从 Guest 的合成表面拷画面，而 Chromium 只为落在视口内的跨进程 frame
 * 维护这张表面。非活动标签是靠移出视口保活的（常驻资源层的 `left:-200vw`），
 * 于是切走标签、收起右栏、进设置页之后截图会一直挂着，把整轮对话拖死。
 *
 * 这条用例在真实 Guest 上锁住两件事：落在视口外时到时限报错而不是无限期等下去；
 * 挪回视口后即便完全透明（用户看不见）也照样截得到——后者是整个修复方案的依据。
 */
const GUEST_COMPOSITING_STOP_MS = 12_000;

async function guestWebContentsId(appInstance: ElectronApplication): Promise<number> {
  return await appInstance.evaluate(({ webContents }) => {
    const guest = webContents.getAllWebContents().find((contents) => contents.getType() === "webview");
    if (!guest) throw new Error("browser_guest_missing");
    return guest.id;
  });
}

/** 只回结论，不把几十万字符的 base64 画面搬过进程边界。 */
async function agentScreenshot(
  appInstance: ElectronApplication,
  webContentsId: number,
): Promise<{ ok: boolean; code?: string; method?: string }> {
  return await appInstance.evaluate(async ({ webContents }, id) => {
    const agent = (globalThis as {
      __ftaiE2EAgent?: {
        screenshot(params: { tabId: string; webContentsId: number }): Promise<unknown>;
      };
    }).__ftaiE2EAgent;
    if (!agent) throw new Error("browser_e2e_agent_missing");
    const host = webContents.getAllWebContents().find(contents => contents.getType() === 'window');
    const tabId = await host!.executeJavaScript(`document.querySelector('webview')?.parentElement?.dataset.browserTabId`);
    const result = await agent.screenshot({ tabId, webContentsId: id }) as {
      ok: boolean;
      error?: { code?: string; details?: { method?: string } };
    };
    return result.ok
      ? { ok: true }
      : { ok: false, code: result.error?.code, method: result.error?.details?.method };
  }, webContentsId);
}

/** 按非活动标签的保活方式把容器挪出视口。 */
async function parkGuestOffscreen(page: Page): Promise<void> {
  await page.evaluate(() => {
    const view = document.querySelector("webview");
    const host = (view?.parentElement ?? view) as HTMLElement | null;
    if (!host) throw new Error("browser_webview_missing");
    host.style.position = "fixed";
    host.style.top = "0px";
    host.style.width = "800px";
    host.style.height = "600px";
    host.style.left = "-200vw";
  });
}

/** 修复后的做法：挪回视口，靠不透明度归零对用户隐身。 */
async function armGuestForCapture(page: Page): Promise<void> {
  await page.evaluate(() => {
    const view = document.querySelector("webview");
    const host = (view?.parentElement ?? view) as HTMLElement | null;
    if (!host) throw new Error("browser_webview_missing");
    host.style.left = "0px";
    host.style.opacity = "0";
  });
}

test("Agent 截图：Guest 落在视口外时到时限报错，挪回视口后透明也截得到", async () => {
  const { app, page, userDataPath } = await launchBrowserApp();
  try {
    const guestId = await guestWebContentsId(app);
    // 机器忙时 Guest 刚有变化可能还拷不出画面，内部的几次重试很快用完；这不是这个用例要测的
    await expect.poll(() => agentScreenshot(app, guestId), { timeout: 30_000 }).toMatchObject({ ok: true });

    await parkGuestOffscreen(page);
    // Chromium 不是一挪出去就停止合成，要给它时间；实测 800ms 时还能截到，12 秒后必挂
    await page.waitForTimeout(GUEST_COMPOSITING_STOP_MS);
    expect(await agentScreenshot(app, guestId)).toMatchObject({
      ok: false,
      code: "browser_agent_command_timeout",
      method: "capturePage",
    });

    await armGuestForCapture(page);
    await expect.poll(() => agentScreenshot(app, guestId), { timeout: 30_000 }).toMatchObject({ ok: true });
  } finally {
    await app.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});
