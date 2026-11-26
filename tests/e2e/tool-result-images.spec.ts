import { resolve } from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createServer, type Server } from "node:http";
import { build } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { expect, test } from "@playwright/test";
import { runPdfJob } from "../../packages/plugins/documents/src/pdf-thread";
import { OfficeEngine, encodeOffice } from "../../packages/plugins/documents/src/office";
import { renderSlides } from "../../packages/plugins/documents/src/slides";
import { minimalPdf } from "../../packages/plugins/documents/tests/fixtures";

let server: Server;
let buildDirectory: string;
let origin: string;
const attachments = new Map<string, string>();
test.beforeEach(async ({ page }) => {
  page.on("pageerror", error => console.error("Tool image page error:", error.message));
});
test.beforeAll(async ({ browser }) => {
  const pdf = await runPdfJob({ kind: "render", bytes: minimalPdf(["中文测试"], { cjk: true }), pages: [1] }, AbortSignal.timeout(30_000));
  const binary = process.env.FTAI_OFFICECLI_BIN ?? resolve("binaries", process.platform === "win32" ? "officecli.exe" : "officecli");
  const engine = new OfficeEngine(binary);
  const deck = await encodeOffice(engine, "pptx", JSON.stringify({ slides: [{ title: "第一页" }, { title: "中文幻灯片第二页" }] }), AbortSignal.timeout(30_000));
  // 用真实 Office 页面与 Playwright 截图造附件，不依赖 officecli 额外探测系统浏览器的环境。
  const directory = await mkdtemp(join(tmpdir(), "ftai-tool-images-"));
  const screenshotPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  let slide: Buffer;
  try {
    const path = join(directory, "中文幻灯片.pptx");
    await writeFile(path, deck);
    const rendered = await renderSlides(binary, path, [2], AbortSignal.timeout(30_000));
    await screenshotPage.setContent(rendered[0]!.html);
    await screenshotPage.evaluate(() => document.fonts.ready);
    slide = await screenshotPage.screenshot();
  } finally {
    await screenshotPage.close();
    await rm(directory, { recursive: true, force: true });
  }
  attachments.set("pdf", `data:image/png;base64,${Buffer.from(pdf.pages[0]!.png).toString("base64")}`);
  attachments.set("slide", `data:image/png;base64,${slide.toString("base64")}`);
  attachments.set("remote", "https://example.invalid/do-not-fetch.png");
  buildDirectory = await mkdtemp(join(tmpdir(), "ftai-tool-images-ui-"));
  await build({
    configFile: false, root: process.cwd(), logLevel: "warn",
    plugins: [tailwindcss()],
    resolve: { alias: { "@": resolve("packages/client/app/src/client"), "@shared": resolve("packages/shared") } },
    define: { "process.env.NODE_ENV": '"production"', __APP_VERSION__: '"e2e"', __FTAI_BROWSER_EXTENSION__: "false", __FTAI_BROWSER_CHANNEL__: '"dev"', __FTAI_BASE_URL__: '"https://ftai.chat"', __FTAI_SENTRY_DSN__: '""', __FTAI_UPDATE_FEED_URL__: '""' },
    build: { outDir: buildDirectory, lib: { entry: resolve("tests/e2e/tool-result-images-harness.ts"), formats: ["es"], fileName: "harness", cssFileName: "harness" } },
  });
  server = createServer(async (request, response) => {
    const path = new URL(request.url!, "http://localhost").pathname;
    if (path === "/") {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end('<html><head><link rel="stylesheet" href="/harness.css"></head><body><div id="app"></div><script type="module" src="/harness.js"></script></body></html>');
    } else if (path.startsWith("/__attachments/")) {
      const data = attachments.get(decodeURIComponent(path.slice("/__attachments/".length)));
      response.statusCode = data ? 200 : 404;
      response.end(data ?? "missing");
    } else {
      const file = await readFile(join(buildDirectory, basename(path))).catch(() => null);
      response.statusCode = file ? 200 : 404;
      response.setHeader("Content-Type", path.endsWith(".css") ? "text/css" : "application/javascript");
      response.end(file);
    }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});
test.afterAll(async () => {
  if (server) await new Promise<void>(done => server.close(() => done()));
  if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true });
});

function events(ids: string[], name = "documents_read", args = "{}") {
  return [
    { type: "turn/start", seq: 1, time: 0, data: { turn: 1 } },
    { type: "tool/call", seq: 2, time: 1, data: { turn: 1, step: 1, callId: "doc", name, arguments: args } },
    { type: "tool/result", seq: 3, time: 2, data: { turn: 1, step: 1, message: { toolCallId: "doc", content: [
      { type: "text", text: '{"contentMode":"visual","renderedPages":[2],"pageCount":2}' },
      ...ids.map(attachmentId => ({ type: "image", attachment: { attachmentId, mediaType: "image/png" } })),
    ] } } },
    { type: "turn/end", seq: 4, time: 3, data: { turn: 1, reason: { kind: "completed" } } },
  ];
}

test("PDF/PPTX 工具图可按需加载、多图放大，重载后从历史恢复", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin);
  await page.waitForFunction(() => Boolean((window as any).toolImageTest));
  await page.evaluate(value => (window as any).toolImageTest.show(value), events(["pdf", "slide"]));
  const toggle = page.locator("button[aria-expanded]").first();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(await page.evaluate(() => (window as any).toolImageTest.reads)).toEqual([]);
  await toggle.click();
  const images = page.locator(".transcript-item-details img");
  await expect(images).toHaveCount(2);
  await expect.poll(() => images.evaluateAll(elements => elements.map(element => [(element as HTMLImageElement).naturalWidth, (element as HTMLImageElement).naturalHeight]))).toEqual([[918, 1188], [1280, 720]]);
  await images.nth(1).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("pptx-lightbox.png") });
  await page.keyboard.press("Escape");
  await page.reload();
  await page.locator("button[aria-expanded]").first().click();
  await expect(page.locator(".transcript-item-details img")).toHaveCount(2);
  await expect.poll(() => page.locator(".transcript-item-details img").first().evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("restored-tool-images.png") });
  await page.evaluate(() => (window as any).toolImageTest.setLocalePreference("en-US"));
  await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
  await expect(page.getByRole("button", { name: "Enlarge tool image", exact: true })).toHaveCount(2);
  await expect(page.locator(".transcript-item-details img").first()).toHaveAttribute("alt", "Image returned by the tool");
  await page.evaluate(() => (window as any).toolImageTest.setLocalePreference("zh-CN"));
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByRole("button", { name: "放大查看工具图片", exact: true })).toHaveCount(2);
  expect(errors).toEqual([]);
});

test("缺失附件给出提示且保留其他图片；远程地址不能触发图片请求", async ({ page }) => {
  const remoteRequests: string[] = [];
  await page.route("https://**/*", route => { remoteRequests.push(route.request().url()); return route.abort(); });
  await page.goto(origin);
  await page.waitForFunction(() => Boolean((window as any).toolImageTest));
  await page.evaluate(value => (window as any).toolImageTest.show(value), events(["missing", "slide", "remote"]));
  await page.locator("button[aria-expanded]").first().click();
  await expect(page.locator(".transcript-item-details img")).toHaveCount(1);
  await expect(page.locator('.transcript-item-details').getByText('图片无法显示', { exact: false })).toHaveCount(2);
  expect(remoteRequests).toEqual([]);
});

test("read 已有宿主图片时不再等待本地路径预览，也不重复显示图片", async ({ page }) => {
  await page.goto(origin);
  await page.waitForFunction(() => Boolean((window as any).toolImageTest));
  await page.evaluate(value => (window as any).toolImageTest.show(value), events(["slide"], "read", JSON.stringify({ type: "image", path: "/removed/original.png" })));
  await page.locator("button[aria-expanded]").first().click();
  await expect(page.locator(".transcript-item-details img")).toHaveCount(1);
  await expect(page.locator(".transcript-detail-empty")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).toolImageTest.reads)).toEqual(["images/slide"]);
});
