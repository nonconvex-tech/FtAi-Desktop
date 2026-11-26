import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { renderSlides } from "../../packages/plugins/documents/src/slides";

let directory: string;
let html: string;

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "ftai-slide-layout-"));
  const binary = process.env.FTAI_OFFICECLI_BIN ?? resolve("binaries", process.platform === "win32" ? "officecli.exe" : "officecli");
  const deck = join(directory, "中文 演示.pptx");
  const env = { ...process.env, OFFICECLI_SKIP_UPDATE: "1", OFFICECLI_NO_AUTO_INSTALL: "1", OFFICECLI_NO_AUTO_RESIDENT: "1" };
  execFileSync(binary, ["create", deck], { env });
  execFileSync(binary, ["add", deck, "/", "--type", "slide", "--prop", "title=中文幻灯片标题"], { env });
  html = (await renderSlides(binary, deck, [1], AbortSignal.timeout(30_000)))[0]!.html;
});

test.afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

test("容器首次没有布局时，在相同 iframe 视口内恢复布局也会重算缩放", async ({ page }) => {
  await page.setContent('<iframe sandbox="allow-scripts" style="width:400px;height:225px;border:0"></iframe>');
  const iframe = page.locator("iframe");
  // 固定视口尺寸，只延迟查看器容器的布局，确定覆盖首次 clientWidth=0 且随后没有 window.resize 的边界。
  const deferred = html.replace("</head>", '<style id="defer-layout">.main{display:none!important}</style></head>');
  await iframe.evaluate((element, content) => { (element as HTMLIFrameElement).srcdoc = content; }, deferred);
  const frame = iframe.contentFrame();
  await expect.poll(() => frame.locator(".slide").evaluate(() => typeof (window as unknown as { scaleSlides?: unknown }).scaleSlides)).toBe("function");
  await frame.locator("#defer-layout").evaluate((element) => { element.remove(); });
  await expect.poll(() => frame.locator(".slide").evaluate((slide) => Math.abs(slide.getBoundingClientRect().width - innerWidth))).toBeLessThan(2);
});

test("隐藏时载入的幻灯片在显示、切换标签和改变宽度后仍完整缩放", async ({ page }) => {
  // 使用真实 officecli 输出及与产品相同的独立源沙箱，覆盖 v-show 保活导致首次宽度为 0 的路径。
  await page.setContent('<iframe sandbox="allow-scripts" style="display:none;width:400px;height:225px;border:0"></iframe>');
  const iframe = page.locator("iframe");
  await iframe.evaluate((element, content) => { (element as HTMLIFrameElement).srcdoc = content; }, html);
  const frame = iframe.contentFrame();
  await frame.locator(".slide").waitFor({ state: "attached" });
  // 等查看器的首次缩放确已在隐藏状态执行完，避免只测到显示后才执行脚本的正常路径。
  await expect.poll(() => frame.locator(".slide").evaluate(() => typeof (window as unknown as { scaleSlides?: unknown }).scaleSlides)).toBe("function");
  await iframe.evaluate((element) => { element.style.display = "block"; });
  for (const width of [400, 700, 320]) {
    await iframe.evaluate((element, value) => {
      element.style.width = `${value}px`;
      element.style.height = `${value * 9 / 16}px`;
    }, width);
    await expect.poll(async () => frame.locator(".slide").evaluate((slide) => {
      const rect = slide.getBoundingClientRect();
      return Math.abs(rect.width - innerWidth) < 2 && rect.left >= -2 && rect.right <= innerWidth + 2;
    })).toBe(true);
    await expect(frame.locator(".slide")).toContainText("中文幻灯片标题");
    await iframe.evaluate((element) => { element.style.display = "none"; });
    await iframe.evaluate((element) => { element.style.display = "block"; });
  }
  await page.screenshot({ path: test.info().outputPath("visible-resized-slide.png") });
});
