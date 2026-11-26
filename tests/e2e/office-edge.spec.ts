import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { OfficeEngine, encodeOffice, renderOffice, withOfficeFile } from "../../packages/plugins/documents/src/office";
import { captureHtmlWithEdge, withEdgeHtml } from "../../packages/plugins/documents/src/edge-screenshot";

const require = createRequire(new URL("../../packages/plugins/documents/package.json", import.meta.url));
const { createCanvas, loadImage } = require("@napi-rs/canvas") as typeof import("../../packages/plugins/documents/node_modules/@napi-rs/canvas");
const engine = new OfficeEngine(process.env.FTAI_OFFICECLI_BIN ?? resolve("binaries", "officecli.exe"));
const colors = [[230, 244, 255], [255, 244, 214], [232, 245, 233]];
let bytes: Uint8Array;
let docxBytes: Uint8Array;
let xlsxBytes: Uint8Array;
const signal = () => AbortSignal.timeout(45_000);
const temporaryJobs = async () => (await readdir(tmpdir())).filter(name => name.startsWith(`ftai-edge-render-${process.pid}-`)).sort();
async function ownedBrowsers() {
  const command = `@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*ftai-edge-render-${process.pid}-*' }).Count`;
  const { stdout } = await promisify(execFile)(resolve(process.env.SystemRoot ?? "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true });
  return Number(stdout.trim());
}

test.skip(process.platform !== "win32", "Windows OfficeCLI/Edge 启动器回归");
test.beforeAll(async () => {
  const original = await encodeOffice(engine, "pptx", JSON.stringify({ slides: [
    { title: "中文第一页", bullets: ["春风与山川"] },
    { title: "中文第二页", bullets: ["中文路径与空格"] },
    { title: "中文第三页", bullets: ["文档预览结束"] },
  ] }), signal());
  bytes = await withOfficeFile("pptx", original, async file => {
    await engine.batch(file, colors.map((color, index) => ({ command: "set", path: `/slide[${index + 1}]`, props: {
      background: color.map(value => value.toString(16).padStart(2, "0")).join(""),
    } })), signal());
    return readFile(file.path);
  });
  const docx = await encodeOffice(engine, "docx", "中文第一页：春风与山川\n中文第二页：分页与标点，正常！", signal());
  docxBytes = await withOfficeFile("docx", docx, async file => {
    await engine.batch(file, [
      { command: "set", path: "/body/p[1]", props: { size: "28", fill: "E6F4FF" } },
      { command: "set", path: "/body/p[2]", props: { size: "28", fill: "FFF4D6", pageBreakBefore: "true" } },
    ], signal());
    return readFile(file.path);
  });
  const xlsx = await encodeOffice(engine, "xlsx", JSON.stringify({ sheets: [
    { name: "第一页", rows: [["中文第一页", "金额"], ["营收", 1200]] },
    { name: "第二页", rows: [["中文第二页", "同比增长"], ["标点，正常！", "15%"]] },
  ] }), signal());
  xlsxBytes = await withOfficeFile("xlsx", xlsx, async file => {
    await engine.batch(file, [
      { command: "set", path: "/第一页/A1", props: { fill: "E6F4FF", size: "28" } },
      { command: "set", path: "/第二页/A1", props: { fill: "FFF4D6", size: "28" } },
      ...["第一页", "第二页"].flatMap(name => [
        { command: "set", path: `/${name}/col[A]`, props: { width: "40" } },
        { command: "set", path: `/${name}/col[B]`, props: { width: "25" } },
      ]),
    ], signal());
    return readFile(file.path);
  });
});

async function checkPage(png: Uint8Array, number: number) {
  const image = await loadImage(Buffer.from(png));
  expect([image.width, image.height]).toEqual([1280, 720]);
  const context = createCanvas(1280, 720).getContext("2d");
  context.drawImage(image, 0, 0);
  // 三张用不同底色，防止只验证 PNG 存在而错把错误页、白页或第一页当成第二页。
  expect([...context.getImageData(3, 3, 1, 1).data].slice(0, 3)).toEqual(colors[number - 1]);
}

test("真实 OfficeCLI 排版经 Edge 截第 2 张，正确返回总页数与完整图片", async () => {
  const before = await temporaryJobs();
  const visual = await renderOffice(engine, "pptx", bytes, [2], signal());
  expect(visual).toMatchObject({ totalUnits: 3, hasMore: false });
  expect(visual.pages.map(page => page.number)).toEqual([2]);
  await checkPage(visual.pages[0]!.png, 2);
  await test.info().attach("第二页中文截图", { body: Buffer.from(visual.pages[0]!.png), contentType: "image/png" });
  expect(await temporaryJobs()).toEqual(before);
  expect(await ownedBrowsers()).toBe(0);
});

test("并发读取独立截图，乱序与重复页码不会串页，结束后清理临时 profile", async () => {
  const before = await temporaryJobs();
  const [multiple, single] = await Promise.all([
    renderOffice(engine, "pptx", bytes, [3, 1, 3], signal()),
    renderOffice(engine, "pptx", bytes, [2], signal()),
  ]);
  expect(multiple.pages.map(page => page.number)).toEqual([1, 3]);
  for (const page of [...multiple.pages, ...single.pages]) await checkPage(page.png, page.number);
  expect(await temporaryJobs()).toEqual(before);
  expect(await ownedBrowsers()).toBe(0);
});

test("截图启动后取消与超时都回收任务目录，不留下浏览器 profile", async () => {
  const before = await temporaryJobs();
  const controller = new AbortController();
  const running = captureHtmlWithEdge("<html><body>cancel</body></html>", 1280, 720, controller.signal);
  const timer = setTimeout(() => controller.abort(new Error("turn interrupted")), 100);
  try { await expect(running).rejects.toThrow(/turn interrupted|aborted/); }
  finally { clearTimeout(timer); }
  expect(await temporaryJobs()).toEqual(before);
  await expect(captureHtmlWithEdge("<html><body>timeout</body></html>", 1280, 720, signal(), 50)).rejects.toThrow(/aborted|timeout/i);
  expect(await temporaryJobs()).toEqual(before);
  expect(await ownedBrowsers()).toBe(0);
});

async function checkOfficePage(png: Uint8Array, number: number, format: "docx" | "xlsx") {
  const image = await loadImage(Buffer.from(png));
  if (format === "docx") {
    // A4 的 841.9pt 在 96dpi 下不是整数，元素包围盒的向外取整可相差 1px。
    expect(image.width).toBe(794);
    expect(image.height).toBeGreaterThanOrEqual(1123);
    expect(image.height).toBeLessThanOrEqual(1124);
  } else expect([image.width, image.height]).toEqual([1600, 1200]);
  const context = createCanvas(image.width, image.height).getContext("2d");
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, image.width, image.height).data;
  let colored = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (colors[number - 1]!.every((value, channel) => pixels[index + channel] === value)) colored++;
  }
  // 正确纸张/工作表必须出现其专属颜色，不能接受有尺寸的错误页、空白页或另一页。
  expect(colored).toBeGreaterThan(500);
}

test("DOCX 等完整分页后截第二页，默认返回全部页并保留顺序、纸张尺寸", async () => {
  const before = await temporaryJobs();
  const second = await renderOffice(engine, "docx", docxBytes, [2], signal());
  expect(second).toMatchObject({ totalUnits: 2, hasMore: false });
  expect(second.pages.map(page => page.number)).toEqual([2]);
  await checkOfficePage(second.pages[0]!.png, 2, "docx");
  const all = await renderOffice(engine, "docx", docxBytes, undefined, signal());
  expect(all.pages.map(page => page.number)).toEqual([1, 2]);
  for (const page of all.pages) await checkOfficePage(page.png, page.number, "docx");
  await test.info().attach("DOCX 第二页", { body: Buffer.from(second.pages[0]!.png), contentType: "image/png" });
  expect(await temporaryJobs()).toEqual(before);
  expect(await ownedBrowsers()).toBe(0);
});

test("XLSX 实际切换中文工作表，乱序去重与并发 DOCX 不串页", async () => {
  const before = await temporaryJobs();
  const [sheets, document] = await Promise.all([
    renderOffice(engine, "xlsx", xlsxBytes, [2, 1, 2], signal()),
    renderOffice(engine, "docx", docxBytes, [2], signal()),
  ]);
  expect(sheets).toMatchObject({ totalUnits: 2, hasMore: false });
  expect(sheets.pages.map(page => page.number)).toEqual([1, 2]);
  for (const page of sheets.pages) await checkOfficePage(page.png, page.number, "xlsx");
  await checkOfficePage(document.pages[0]!.png, 2, "docx");
  await test.info().attach("XLSX 第二表", { body: Buffer.from(sheets.pages[1]!.png), contentType: "image/png" });
  expect(await temporaryJobs()).toEqual(before);
  expect(await ownedBrowsers()).toBe(0);
});

test("DOCX/XLSX 越界页码报错，排版时取消也回收独立浏览器与临时文件", async () => {
  const before = await temporaryJobs();
  for (const [format, content] of [["docx", docxBytes], ["xlsx", xlsxBytes]] as const) {
    await expect(renderOffice(engine, format, content, [3], signal())).rejects.toMatchObject({ code: "invalid_document_pages" });
  }
  const controller = new AbortController();
  const running = withEdgeHtml("<html><body>cancel</body></html>", controller.signal, async () => "unexpected");
  const timer = setTimeout(() => controller.abort(new Error("layout interrupted")), 100);
  try { await expect(running).rejects.toThrow("layout interrupted"); }
  finally { clearTimeout(timer); }
  expect(await temporaryJobs()).toEqual(before);
  expect(await ownedBrowsers()).toBe(0);
});

test("长 DOCX 没有分页符时也等待浏览器自动分页，第二页不会退回首页", async () => {
  const before = await temporaryJobs();
  const content = Array.from({ length: 100 }, (_, index) => `自动分页第 ${index + 1} 段：春风与山川，中文显示正常。`).join("\n");
  const long = await encodeOffice(engine, "docx", content, signal());
  const initial = await withOfficeFile("docx", long, file => engine.run(["view", file.path, "html"], signal()));
  // 输入只有一个纸张容器：第二页必须由实际排版产生，不能只数源 HTML 的显式分页。
  expect(initial.stdout.match(/<div class="page"\s/g)).toHaveLength(1);
  const visual = await renderOffice(engine, "docx", long, [1, 2], signal());
  expect(visual.totalUnits).toBeGreaterThan(1);
  expect(visual.pages.map(page => page.number)).toEqual([1, 2]);
  expect(Buffer.from(visual.pages[0]!.png).equals(Buffer.from(visual.pages[1]!.png))).toBe(false);
  for (const page of visual.pages) {
    const image = await loadImage(Buffer.from(page.png));
    const context = createCanvas(image.width, image.height).getContext("2d");
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(100, 80, 600, 900).data;
    let ink = 0;
    for (let index = 0; index < pixels.length; index += 4) if (pixels[index]! < 100 && pixels[index + 1]! < 100 && pixels[index + 2]! < 100) ink++;
    expect(ink).toBeGreaterThan(1000);
  }
  expect(await temporaryJobs()).toEqual(before);
  expect(await ownedBrowsers()).toBe(0);
});
