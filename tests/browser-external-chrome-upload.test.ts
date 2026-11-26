import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChromeAgentController } from "../apps/electron/main/browser/external/chrome-agent-controller";
import { EXTERNAL_BROWSER_DEBUGGER_COMMANDS } from "@shared/browser/external/protocol";
import { createFakePage, PAGE_TAB } from "./helpers/fake-chrome-page";

/**
 * Chrome 动作层的上传动作。
 *
 * 动作层（FtAi 主进程）按元素编号找到文件选择框，经扩展转发 `DOM.setFileInputFiles`；
 * 与内置一致，执行前先在主进程检查本机文件存在（CDP 对不存在的路径不报错，表单会静默拿到空文件），
 * 不存在报 `file_not_found`（details.path）；参数不对报 `invalid_params`；页面跳了站报 `page_navigated`。
 */

const conv = { conversationId: "session-1", title: "季度复盘" };
const target = { ...conv, tabId: PAGE_TAB };
/** 测试运行目录里一定存在的文件，当作「本机文件」。 */
const EXISTING = resolve("package.json");
const MISSING = resolve("does-not-exist-upload.png");

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

async function settle<T>(promise: Promise<T>, maxMs = 40_000): Promise<T> {
  let outcome: { value: T } | undefined;
  void promise.then((value) => { outcome = { value }; }, (error) => { outcome = { value: error as T }; });
  let elapsed = 0;
  while (!outcome && elapsed <= maxMs) { await vi.advanceTimersByTimeAsync(25); elapsed += 25; }
  if (!outcome) throw new Error(`动作在 ${maxMs}ms 内没有结束（悬挂）`);
  return outcome.value;
}

function setup() {
  const page = createFakePage();
  const controller = new ChromeAgentController(page.channel as never);
  const act = async (fields: Record<string, unknown>) => (await settle(controller.act({ ...target, ...fields } as never))) as any;
  return { page, act };
}

describe("上传动作（kind: upload）", () => {
  it("取过结构后上传到文件选择框：发 DOM.setFileInputFiles（文件路径、元素的 backendNodeId），结果 ok", async () => {
    const s = setup();
    await s.act({ kind: "snapshot" });
    const result = await s.act({ kind: "upload", ref: "e2", paths: [EXISTING] });
    expect(result).toMatchObject({ ok: true });
    expect(s.page.commands("DOM.setFileInputFiles").map((item) => item.params)).toEqual([{ files: [EXISTING], backendNodeId: 9 }]);
  });

  it("元素引用可以带 @ 前缀", async () => {
    const s = setup();
    await s.act({ kind: "snapshot" });
    expect(await s.act({ kind: "upload", ref: "@e2", paths: [EXISTING] })).toMatchObject({ ok: true });
  });

  it("带上审批时的站点、页面还在这个站点：照常上传", async () => {
    const s = setup();
    await s.act({ kind: "snapshot" });
    expect(await s.act({ kind: "upload", ref: "e2", paths: [EXISTING], expectedOrigin: "https://a.example" })).toMatchObject({ ok: true });
    expect(s.page.commands("DOM.setFileInputFiles")).toHaveLength(1);
  });

  it("本机文件不存在：报 file_not_found，details.path 是那个路径，不发上传命令", async () => {
    const s = setup();
    await s.act({ kind: "snapshot" });
    const result = await s.act({ kind: "upload", ref: "e2", paths: [EXISTING, MISSING] });
    expect(result).toMatchObject({ ok: false, error: { code: "file_not_found", details: { path: MISSING } } });
    expect(s.page.commands("DOM.setFileInputFiles")).toEqual([]);
  });

  it("页面在审批后跳到了别的站点：报 page_navigated，不发上传命令", async () => {
    const s = setup();
    await s.act({ kind: "snapshot" });
    const result = await s.act({ kind: "upload", ref: "e2", paths: [EXISTING], expectedOrigin: "https://elsewhere.example" });
    expect(result).toMatchObject({ ok: false, error: { code: "page_navigated" } });
    expect(s.page.commands("DOM.setFileInputFiles")).toEqual([]);
  });

  it.each([
    ["paths 缺省", { ref: "e2" }],
    ["paths 不是数组", { ref: "e2", paths: EXISTING }],
    ["paths 是空数组", { ref: "e2", paths: [] }],
    ["paths 里有非字符串", { ref: "e2", paths: [EXISTING, 7] }],
    ["paths 里有相对路径", { ref: "e2", paths: ["a.png"] }],
    ["一次超过 20 个文件", { ref: "e2", paths: Array.from({ length: 21 }, () => EXISTING) }],
    ["元素引用格式不对", { ref: "button", paths: [EXISTING] }],
  ])("参数不对（%s）：invalid_params，不发任何命令；同一页上合法的上传照常成功（对照）", async (_label, fields) => {
    const s = setup();
    await s.act({ kind: "snapshot" });
    s.page.clearSent();
    expect(await s.act({ kind: "upload", ...fields })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(s.page.commands("DOM.setFileInputFiles")).toEqual([]);
    // 对照：上传动作本身是认得的，参数对了就能传上去（排除「整个 upload 动作都不认识」也报 invalid_params 的情况）
    expect(await s.act({ kind: "upload", ref: "e2", paths: [EXISTING] })).toMatchObject({ ok: true });
  });

  it("还没取结构：报 no_snapshot", async () => {
    const s = setup();
    expect(await s.act({ kind: "upload", ref: "e2", paths: [EXISTING] })).toMatchObject({ ok: false, error: { code: "no_snapshot" } });
  });

  it("目标不是文件选择框（CDP 报错）：报 command_failed", async () => {
    const s = setup();
    await s.act({ kind: "snapshot" });
    s.page.overrides.set("DOM.setFileInputFiles", () => { throw new Error("Node is not a file input element"); });
    expect(await s.act({ kind: "upload", ref: "e1", paths: [EXISTING] })).toMatchObject({ ok: false, error: { code: "command_failed" } });
  });

  it("上传发出的每条调试命令都在两侧共用的白名单里（与扩展放行的口径一致）", async () => {
    const s = setup();
    await s.act({ kind: "snapshot" });
    await s.act({ kind: "upload", ref: "e2", paths: [EXISTING] });
    for (const method of new Set(s.page.methods())) expect(EXTERNAL_BROWSER_DEBUGGER_COMMANDS).toContain(method);
    expect(s.page.methods()).toContain("DOM.setFileInputFiles");
  });
});
