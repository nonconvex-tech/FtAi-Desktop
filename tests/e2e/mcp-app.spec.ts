import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild, type Plugin } from "esbuild";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
let buildRoot = "";
let rendererPath = "";
let mainPath = "";
let preloadPath = "";

async function buildHarness(): Promise<void> {
  buildRoot = await mkdtemp(join(tmpdir(), "ftai-mcp-app-e2e-"));
  rendererPath = join(buildRoot, "index.html");
  mainPath = join(buildRoot, "main.mjs");
  preloadPath = join(buildRoot, "preload.cjs");

  const view = await esbuild({
    entryPoints: [join(repositoryRoot, "tests/e2e/mcp-app-view.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "chrome120",
    write: false,
  });
  const viewScript = view.outputFiles[0].text;
  const virtualView: Plugin = {
    name: "mcp-app-view-source",
    setup(build) {
      build.onResolve({ filter: /^virtual:mcp-app-view$/ }, () => ({
        path: "mcp-app-view-source",
        namespace: "mcp-app-e2e",
      }));
      build.onLoad({ filter: /.*/, namespace: "mcp-app-e2e" }, () => ({
        contents: `export default ${JSON.stringify(viewScript)};`,
        loader: "js",
      }));
    },
  };
  await esbuild({
    entryPoints: [join(repositoryRoot, "tests/e2e/mcp-app-harness.ts")],
    outfile: join(buildRoot, "harness.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "chrome120",
    // 夹具复用 mcp-app-host 的应用信息，和浏览器夹具一样在构建时提供版本号。
    define: { __APP_VERSION__: JSON.stringify("e2e") },
    plugins: [virtualView],
  });
  await writeFile(
    join(buildRoot, "harness.css"),
    [
      "html, body { margin: 0; height: 100%; overflow: hidden; }",
      "#scroll-host { height: 260px; width: 520px; overflow-y: auto; position: relative; }",
      "#inline-anchor { position: relative; height: 180px; width: 480px; }",
      "#scroll-spacer { height: 600px; }",
      "#panel-host { position: relative; height: 240px; width: 480px; }",
      "#stash { position: fixed; left: -200vw; top: 0; width: 0; height: 0; overflow: hidden; }",
      "#surface { position: absolute; inset: 0; width: 100%; height: 100%; }",
      "#surface[data-parked='true'] { position: fixed; inset: auto; left: -200vw; top: 0; width: 480px; height: 180px; }",
      "#sandbox { display: block; width: 100%; height: 100%; border: 0; }",
    ].join("\n"),
  );
  await writeFile(
    rendererPath,
    "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; frame-src ftai-mcp-app:\"><link rel=\"stylesheet\" href=\"./harness.css\"></head><body><script src=\"./harness.js\"></script></body></html>",
  );
  await Promise.all([
    esbuild({
      entryPoints: [join(repositoryRoot, "tests/e2e/mcp-app-electron-main.ts")],
      outfile: mainPath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["electron"],
    }),
    esbuild({
      entryPoints: [join(repositoryRoot, "tests/e2e/mcp-app-preload.ts")],
      outfile: preloadPath,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      external: ["electron"],
    }),
  ]);
}

async function launch(): Promise<{ app: ElectronApplication; page: Page; userDataPath: string }> {
  const userDataPath = await mkdtemp(join(tmpdir(), "ftai-mcp-app-profile-"));
  const app = await electron.launch({
    args: [mainPath],
    cwd: repositoryRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      FTAI_MCP_APP_E2E_RENDERER_PATH: rendererPath,
      FTAI_MCP_APP_E2E_PRELOAD_PATH: preloadPath,
      FTAI_MCP_APP_E2E_USER_DATA_PATH: userDataPath,
    },
  });
  const page = await app.firstWindow();
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      process.stderr.write(`[mcp-app-e2e:${message.type()}] ${message.text()}\n`);
    }
  });
  page.on("pageerror", (error) => {
    process.stderr.write(`[mcp-app-e2e:pageerror] ${error.message}\n`);
  });
  await page.waitForLoadState("domcontentloaded");
  return { app, page, userDataPath };
}

async function findAppFrame(page: Page) {
  try {
    await expect.poll(async () => {
      for (const frame of page.frames()) {
        if (await frame.locator("#mcp-app-view").count()) return true;
      }
      return false;
    }).toBe(true);
  } catch (error) {
    const frames = await Promise.all(page.frames().map(async (frame) => ({
      url: frame.url(),
      body: await frame.locator("body").innerText().catch(() => "<unreadable>"),
    })));
    throw new Error(`MCP App frame timeout: ${JSON.stringify(frames)}`, { cause: error });
  }
  for (const frame of page.frames()) {
    if (await frame.locator("#mcp-app-view").count()) return frame;
  }
  throw new Error("MCP App inner frame was not found");
}

test.beforeAll(buildHarness);
test.afterAll(async () => {
  if (buildRoot) await rm(buildRoot, { recursive: true, force: true });
});

test("官方 App SDK 在独立 origin Sandbox 中完成生命周期且无法读取宿主凭据", async () => {
  const { app, page, userDataPath } = await launch();
  try {
    await expect(page.locator("#host-electron")).toHaveText("host-electron-exposed");
    expect(await page.evaluate(() => localStorage.getItem("ftai-e2e-token"))).toBe("host-secret");

    const sandboxSrc = await page.locator("#sandbox").getAttribute("src");
    expect(sandboxSrc).toMatch(/^ftai-mcp-app:\/\/[0-9a-f-]+\/sandbox-proxy\.html/);
    const appFrame = await findAppFrame(page);
    await expect(appFrame.locator("#mcp-form-input")).toHaveValue("official-sdk-input");
    await expect(appFrame.locator("#mcp-form-result")).toHaveText("official-sdk-result");
    await expect(appFrame.locator("#mcp-theme")).toHaveAttribute("data-value", "light");
    await expect(appFrame.locator("#mcp-security")).toHaveAttribute("data-top-dom", "blocked");
    await expect(appFrame.locator("#mcp-security")).toHaveAttribute("data-top-token", "blocked");
    await expect(appFrame.locator("#mcp-security")).toHaveAttribute("data-electron", "blocked");
    await expect(appFrame.locator("#mcp-security")).toHaveAttribute("data-parent-electron", "blocked");
    await expect(appFrame.locator("#mcp-security")).toHaveAttribute("data-dynamic-code", "allowed");
    await expect(appFrame.locator("#mcp-security")).toHaveAttribute("data-blob-worker", "allowed");
    await expect(page.locator("#sandbox")).toHaveCSS("height", "180px");
    expect(await appFrame.evaluate(() => window.innerHeight)).toBe(180);

    // 验证 moveBefore 跨容器迁移（内联锚点 -> 侧栏面板 -> 离屏保活仓 -> 回到内联锚点）不重载 iframe、不丢输入状态与 Bridge 通道
    await appFrame.locator("#mcp-form-input").fill("state-preserved-across-move");
    await page.evaluate(() => {
      const api = (window as unknown as {
        __mcpAppE2e: { moveTo: (id: string) => void; setTheme: (t: "light" | "dark") => void };
      }).__mcpAppE2e;
      api.moveTo("panel-host");
      api.moveTo("stash");
      api.moveTo("inline-anchor");
      api.setTheme("dark");
    });
    await expect(appFrame.locator("#mcp-theme")).toHaveAttribute("data-value", "dark");
    await expect(appFrame.locator("#mcp-form-input")).toHaveValue("state-preserved-across-move");
    expect(await page.evaluate(() => (window as unknown as { __mcpAppE2e: { proxyReadyCount: () => number } }).__mcpAppE2e.proxyReadyCount())).toBe(1);

    // 验证指针悬停在跨源双层 iframe 内联容器上方时，滚轮事件由 Chromium 原生滚动链直达外层滚动容器
    const box = await page.locator("#sandbox").boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.wheel(0, 160);
    await expect.poll(async () => page.evaluate(() => document.getElementById("scroll-host")?.scrollTop ?? 0)).toBeGreaterThan(0);
  } finally {
    await app.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});
