import { describe, expect, it } from "vitest";
import { ChromeAgentController } from "../apps/electron/main/browser/external/chrome-agent-controller";
import { createFakePage, PAGE_TAB, type FakePage } from "./helpers/fake-chrome-page";

/**
 * Chrome 一侧：Chrome 动作层发出的调试命令。
 *
 * - 回归：视口截图的 clip 带页面滚动偏移（cssVisualViewport.pageX / pageY），保留最长边 1568 的缩小规则；
 * - 整页：captureBeyondViewport + clip 取 cssContentSize，按最长边 1568 缩小，结果写明缩放比例与整页尺寸；
 * - 区域：放大到区域 4 倍 CSS 像素、最长边不超过 1568，clip.scale 乘在 DPR 之上；
 * - 坐标动作：点击（含右键、双击）、悬停、拖拽、横向 / 指定落点滚动、不带编号的逐字输入，坐标按参照截图换算成 CSS 像素；
 * - 参照：按标签记最近一次视口截图；整页 / 区域不改参照；截图失败不更新；视口变了 / 越界分别报错。
 *   （「标签关闭删掉参照」在 Chrome 一侧观察不到：Chrome 的标签编号不复用，只在内置一侧测。）
 *
 * 替身只在边界：扩展另一端的调试通道（helpers/fake-chrome-page，站在 FtAi 的 debuggerSend 这一侧模拟页面）。
 */

const conv = { conversationId: "session-1", title: "季度复盘" };

interface Viewport { width: number; height: number; pageX: number; pageY: number; dpr: number; content?: { width: number; height: number } }

/** 让假页面报出指定的视口、滚动位置、设备像素比与整页尺寸。 */
function setViewport(page: FakePage, viewport: Viewport) {
  page.state.viewport = { width: viewport.width, height: viewport.height };
  const content = viewport.content ?? { width: viewport.width, height: viewport.height };
  page.overrides.set("Page.getLayoutMetrics", () => ({
    cssVisualViewport: { clientWidth: page.state.viewport.width, clientHeight: page.state.viewport.height, pageX: viewport.pageX, pageY: viewport.pageY, offsetX: 0, offsetY: 0, scale: 1, zoom: 1 },
    cssLayoutViewport: { clientWidth: page.state.viewport.width, clientHeight: page.state.viewport.height, pageX: viewport.pageX, pageY: viewport.pageY },
    cssContentSize: { x: 0, y: 0, width: content.width, height: content.height },
    layoutViewport: { clientWidth: page.state.viewport.width, clientHeight: page.state.viewport.height, pageX: viewport.pageX, pageY: viewport.pageY },
    contentSize: { x: 0, y: 0, width: content.width, height: content.height },
  }));
  page.overrides.set("Runtime.evaluate", (params) => {
    const expression = String(params?.expression);
    if (expression.includes("devicePixelRatio")) return { result: { type: "number", value: viewport.dpr } };
    if (expression.includes("location.origin")) return { result: { value: new URL(page.state.url).origin } };
    if (expression.includes("location")) return { result: { value: page.state.url } };
    if (expression.includes("innerText")) return { result: { value: page.state.textPresent } };
    return { result: { value: undefined } };
  });
}

function setup(viewport: Viewport = { width: 1000, height: 673, pageX: 0, pageY: 0, dpr: 1 }) {
  const page = createFakePage();
  setViewport(page, viewport);
  const controller = new ChromeAgentController(page.channel as never);
  const act = (fields: Record<string, unknown>, tabId = PAGE_TAB) => controller.act({ ...conv, tabId, ...fields } as never) as Promise<any>;
  const shots = () => page.commands("Page.captureScreenshot").map((item) => item.params as Record<string, any>);
  return { page, controller, act, shots };
}

describe("页面滚动后截视口，clip 要带滚动偏移", () => {
  it("纵向滚到 3000：clip 的 x / y 是 cssVisualViewport.pageX / pageY，不是 0, 0", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 3000, dpr: 1 });

    const result = await s.act({ kind: "screenshot" });

    expect(result.ok).toBe(true);
    expect(s.shots()).toHaveLength(1);
    expect(s.shots()[0].clip).toMatchObject({ x: 0, y: 3000, width: 1000, height: 673, scale: 1 });
  });

  it("横纵都滚过（900, 2100）：clip 从 (900, 2100) 开始", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 900, pageY: 2100, dpr: 1 });
    await s.act({ kind: "screenshot" });
    expect(s.shots()[0].clip).toMatchObject({ x: 900, y: 2100 });
  });

  it("DPR=2 走缩小路径时同样带偏移，并保留最长边 1568 的缩小规则（1000×673 → 1568×1055）", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 400, pageY: 2100, dpr: 2 });

    const result = await s.act({ kind: "screenshot" });

    const clip = s.shots()[0].clip;
    expect(clip).toMatchObject({ x: 400, y: 2100, width: 1000, height: 673 });
    expect(clip.scale).toBeCloseTo(0.784, 3);
    expect(result.data).toMatchObject({ kind: "viewport", width: 1568, height: 1055 });
  });
});

describe("视口截图的结果", () => {
  it("kind 为 viewport；width/height 是图片像素；scale 是图片像素 / CSS 像素", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 0, dpr: 1 });
    const result = await s.act({ kind: "screenshot" });
    expect(result.data).toMatchObject({ kind: "viewport", width: 1000, height: 673, scale: 1 });
    expect(s.shots()[0].captureBeyondViewport, "视口截图不截视口外").not.toBe(true);
  });
});

describe("整页截图", () => {
  it("captureBeyondViewport，clip 取整页 CSS 尺寸，按最长边 1568 缩小；结果写明缩放比例与整页尺寸", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 3000, dpr: 1, content: { width: 1000, height: 10_000 } });

    const result = await s.act({ kind: "screenshot", fullPage: true });

    expect(result.ok).toBe(true);
    const params = s.shots()[0];
    expect(params.captureBeyondViewport).toBe(true);
    expect(params.clip).toMatchObject({ x: 0, y: 0, width: 1000, height: 10_000 });
    expect(params.clip.scale * 10_000).toBeLessThanOrEqual(1568.5);
    expect(params.clip.scale * 10_000).toBeGreaterThan(1500);
    expect(result.data).toMatchObject({ kind: "fullPage", pageWidth: 1000, pageHeight: 10_000 });
    expect(Math.max(result.data.width, result.data.height)).toBeLessThanOrEqual(1568);
    expect(result.data.scale).toBeCloseTo(result.data.width / 1000, 2);
    expect(result.data.truncated).not.toBe(true);
  });

  it("DPR=2：缩小比例同样按设备像素算（clip.scale × DPR × 长边 ≤ 1568）", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 0, dpr: 2, content: { width: 1400, height: 3000 } });
    const result = await s.act({ kind: "screenshot", fullPage: true });
    const clip = s.shots()[0].clip;
    expect(clip.scale * 2 * 3000).toBeLessThanOrEqual(1568.5);
    expect(result.data.height).toBeLessThanOrEqual(1568);
    expect(result.data).toMatchObject({ kind: "fullPage", pageWidth: 1400, pageHeight: 3000 });
  });
});

describe("区域截图", () => {
  it("DPR=1：clip 用页面坐标（滚动偏移 + 区域），放大到 4 倍 CSS 像素；结果写明 scale", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 200, pageY: 400, dpr: 1 });
    await s.act({ kind: "screenshot" });

    const result = await s.act({ kind: "screenshot", region: { x: 100, y: 100, width: 360, height: 220 } });

    expect(result.ok).toBe(true);
    expect(s.shots()[1].clip).toMatchObject({ x: 300, y: 500, width: 360, height: 220, scale: 4 });
    expect(result.data).toMatchObject({ kind: "region", width: 1440, height: 880, scale: 4 });
  });

  it("DPR=2：scale 乘在 DPR 之上，clip.scale 取 2，得到的仍是 4 倍 CSS 像素", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 0, dpr: 2 });
    await s.act({ kind: "screenshot" });
    // 参照图 1568×1055；区域按它的比例给（CSS 100,100 起 360×220）
    const ratio = 1568 / 1000;

    const result = await s.act({ kind: "screenshot", region: { x: 100 * ratio, y: 100 * 1055 / 673, width: 360 * ratio, height: 220 * 1055 / 673 } });

    const clip = s.shots()[1].clip;
    expect(clip.x).toBeCloseTo(100, 1);
    expect(clip.y).toBeCloseTo(100, 1);
    expect(clip.width).toBeCloseTo(360, 1);
    expect(clip.height).toBeCloseTo(220, 1);
    expect(clip.scale).toBeCloseTo(2, 3);
    expect(result.data.kind).toBe("region");
    expect(result.data.width).toBeCloseTo(1440, -1);
    expect(result.data.scale).toBeCloseTo(4, 1);
  });

  it("区域很大时最长边不超过 1568（4 倍会超时按 1568 封顶）", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 0, dpr: 1 });
    await s.act({ kind: "screenshot" });

    const result = await s.act({ kind: "screenshot", region: { x: 0, y: 0, width: 600, height: 400 } });

    const clip = s.shots()[1].clip;
    expect(clip.scale * 600).toBeLessThanOrEqual(1568.5);
    expect(Math.max(result.data.width, result.data.height)).toBeLessThanOrEqual(1568);
    expect(result.data.scale).toBeCloseTo(result.data.width / 600, 2);
  });

  it("没有视口截图参照：报 screenshot_required，不截图", async () => {
    const s = setup();
    const result = await s.act({ kind: "screenshot", region: { x: 0, y: 0, width: 10, height: 10 } });
    expect(result).toMatchObject({ ok: false, error: { code: "screenshot_required" } });
    expect(s.shots()).toEqual([]);
  });

  it("区域落在参照截图之外：报 coordinate_out_of_range", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    const result = await s.act({ kind: "screenshot", region: { x: 1000, y: 0, width: 10, height: 10 } });
    expect(result).toMatchObject({ ok: false, error: { code: "coordinate_out_of_range" } });
  });

  // 区域部分超出、区域起点为负都由动作层报越界，不截图
  it.each([
    ["只有一部分超出（x + width 超出）", { x: 900, y: 0, width: 200, height: 10 }],
    ["只有一部分超出（y + height 超出）", { x: 0, y: 600, width: 10, height: 100 }],
    ["起点为负数", { x: 0, y: -1, width: 10, height: 10 }],
  ])("区域%s：报 coordinate_out_of_range，不截图", async (_label, region) => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    const result = await s.act({ kind: "screenshot", region });
    expect(result).toMatchObject({ ok: false, error: { code: "coordinate_out_of_range" } });
    expect(s.shots()).toHaveLength(1);
  });
});

describe("坐标动作", () => {
  it("左键单击：按参照截图（DPR=2 缩小后 1568×1055）换算成 CSS 坐标，按下、松开都落在换算后的点；不查元素", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 0, dpr: 2 });
    await s.act({ kind: "screenshot" });
    s.page.clearSent();

    const result = await s.act({ kind: "click", x: 784, y: 527.5 });

    expect(result.ok).toBe(true);
    const [pressed] = s.page.mouse("mousePressed");
    expect(pressed.x).toBeCloseTo(500, 3);
    expect(pressed.y).toBeCloseTo(336.5, 3);
    expect(pressed).toMatchObject({ button: "left", clickCount: 1 });
    expect(s.page.mouse("mouseReleased")).toHaveLength(1);
    for (const method of ["DOM.getBoxModel", "DOM.getNodeForLocation", "DOM.scrollIntoViewIfNeeded"]) {
      expect(s.page.methods(), `坐标点击不该发 ${method}`).not.toContain(method);
    }
  });

  it("右键双击", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    await s.act({ kind: "click", x: 140, y: 220, button: "right", clickCount: 2 });
    expect(s.page.mouse("mousePressed")).toEqual([
      expect.objectContaining({ x: 140, y: 220, button: "right", clickCount: 1 }),
      expect.objectContaining({ x: 140, y: 220, button: "right", clickCount: 2 }),
    ]);
  });

  it("坐标悬停：只移动不按下", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    s.page.clearSent();
    const result = await s.act({ kind: "hover", x: 300, y: 400 });
    expect(result.ok).toBe(true);
    expect(s.page.mouse("mouseMoved").at(-1)).toMatchObject({ x: 300, y: 400 });
    expect(s.page.mouse("mousePressed")).toEqual([]);
  });

  it("拖拽：起点按下、分步移动（按住左键）、终点松开", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    s.page.clearSent();

    const result = await s.act({ kind: "drag", fromX: 38, fromY: 58, toX: 208, toY: 148 });

    expect(result.ok).toBe(true);
    const sequence = s.page.mouse();
    const pressedAt = sequence.findIndex((event) => event.type === "mousePressed");
    const releasedAt = sequence.findIndex((event) => event.type === "mouseReleased");
    expect(sequence[pressedAt]).toMatchObject({ x: 38, y: 58, button: "left" });
    expect(sequence[releasedAt]).toMatchObject({ x: 208, y: 148, button: "left" });
    const moves = sequence.slice(pressedAt + 1, releasedAt);
    expect(moves.length).toBeGreaterThanOrEqual(2);
    for (const move of moves) expect(move).toMatchObject({ type: "mouseMoved", buttons: 1 });
    expect(moves.at(-1)).toMatchObject({ x: 208, y: 148 });
  });

  it("拖拽的终点越界：报 coordinate_out_of_range，不发鼠标事件", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    s.page.clearSent();
    const result = await s.act({ kind: "drag", fromX: 10, fromY: 10, toX: 10, toY: 673 });
    expect(result).toMatchObject({ ok: false, error: { code: "coordinate_out_of_range" } });
    expect(s.page.mouse()).toEqual([]);
  });

  it("坐标为负数：点击、拖拽起点、拖拽终点都报 coordinate_out_of_range，不发鼠标事件", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    s.page.clearSent();
    expect(await s.act({ kind: "click", x: -1, y: 10 })).toMatchObject({ ok: false, error: { code: "coordinate_out_of_range" } });
    expect(await s.act({ kind: "drag", fromX: -2, fromY: 10, toX: 20, toY: 20 })).toMatchObject({ ok: false, error: { code: "coordinate_out_of_range" } });
    expect(await s.act({ kind: "drag", fromX: 2, fromY: 10, toX: 20, toY: -20 })).toMatchObject({ ok: false, error: { code: "coordinate_out_of_range" } });
    expect(s.page.mouse()).toEqual([]);
  });

  it("横向滚动（只给 deltaX）：滚轮的 deltaY 为 0，落在视口中心", async () => {
    const s = setup();
    const result = await s.act({ kind: "scroll", deltaX: 240 });
    expect(result.ok).toBe(true);
    const [wheel] = s.page.mouse("mouseWheel");
    expect(wheel).toMatchObject({ deltaX: 240, deltaY: 0, x: 500 });
  });

  it("指定落点的滚动：落在换算后的 CSS 点", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    await s.act({ kind: "scroll", deltaY: 300, x: 120, y: 80 });
    expect(s.page.mouse("mouseWheel")).toEqual([expect.objectContaining({ x: 120, y: 80, deltaX: 0, deltaY: 300 })]);
  });

  it("不带编号的逐字输入：不点击，按键发给当前焦点", async () => {
    const s = setup();
    const result = await s.act({ kind: "type", text: "ab" });
    expect(result.ok).toBe(true);
    expect(s.page.mouse("mousePressed")).toEqual([]);
    expect(s.page.keys().filter((event) => event.type === "keyDown").map((event) => event.text)).toEqual(["a", "b"]);
  });
});

describe("坐标参照的规则", () => {
  it("还没有视口截图：报 screenshot_required，不发鼠标事件", async () => {
    const s = setup();
    const result = await s.act({ kind: "click", x: 10, y: 10 });
    expect(result).toMatchObject({ ok: false, error: { code: "screenshot_required" } });
    expect(s.page.mouse()).toEqual([]);
  });

  it("截图之后视口变了：报 screenshot_required", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    s.page.state.viewport = { width: 800, height: 673 };
    const result = await s.act({ kind: "click", x: 10, y: 10 });
    expect(result).toMatchObject({ ok: false, error: { code: "screenshot_required" } });
  });

  it("坐标超出参照截图：报 coordinate_out_of_range", async () => {
    const s = setup();
    await s.act({ kind: "screenshot" });
    expect(await s.act({ kind: "click", x: 1000, y: 10 })).toMatchObject({ ok: false, error: { code: "coordinate_out_of_range" } });
    expect(await s.act({ kind: "hover", x: 0, y: -1 })).toMatchObject({ ok: false, error: { code: "coordinate_out_of_range" } });
  });

  it("整页截图不改参照", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 0, dpr: 1, content: { width: 1000, height: 5000 } });
    await s.act({ kind: "screenshot", fullPage: true });
    expect(await s.act({ kind: "click", x: 10, y: 10 })).toMatchObject({ ok: false, error: { code: "screenshot_required" } });
  });

  it("截图失败不更新参照：之后的坐标仍按上一次成功的那张换算", async () => {
    const s = setup({ width: 1000, height: 673, pageX: 0, pageY: 0, dpr: 2 });
    await s.act({ kind: "screenshot" });
    s.page.overrides.set("Page.captureScreenshot", () => ({ data: "" }));
    expect((await s.act({ kind: "screenshot" })).ok).toBe(false);
    s.page.overrides.delete("Page.captureScreenshot");
    s.page.clearSent();

    await s.act({ kind: "click", x: 784, y: 527.5 });
    expect(s.page.mouse("mousePressed")[0]?.x, "应按上一次成功的参照换算").toBeCloseTo(500, 3);
  });
});
