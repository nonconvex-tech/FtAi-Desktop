/**
 * 主进程的托盘（菜单栏图标）菜单：按渲染进程同步来的整份内容建菜单。
 *
 * 照 Codex 的菜单栏菜单：最上面是插件的块（每块一行、带子菜单，如「电脑操控」），下面是「运行中」一组，
 * 再往下是原有的最近对话、新对话、打开应用、退出。Electron 的原生菜单只能把图标放在文字左边，
 * 所以插件给的几个应用图标合成一张画在这一行左边。插件的普通项点了只回传点击、不唤起窗口；会话项（「打开对话：<标题>」）
 * 与「最近」「运行中」的会话一样，点了唤起主窗口并打开那个对话。插件项的文字按「最近」一组的同一规则截到 40 字。
 *
 * 经 IPC 处理器（`registerTrayIpc` 注册的 `trayIpc.syncMenu`）同步，断言 `Tray.setContextMenu` 收到的菜单模板，
 * 点击后推给渲染进程的事件按契约对象的通道名核对。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trayIpc, type TrayMenuLabels, type TrayMenuPayload, type TrayMenuSection, type TraySession } from "@shared/ipc/tray";
import { electron, electronTray, fakeMainWindow, fakeTray } from "./helpers/electron-tray";
import { invokeHandlerData } from "./helpers/ipc-main";

vi.mock("electron", async () => (await import("./helpers/electron-tray")).electron);

const { TrayManager } = await import("../apps/electron/main/tray-manager");
const { registerTrayIpc } = await import("../apps/electron/main/ipc/tray.ipc");

const LABELS: TrayMenuLabels = {
  recent: "最近",
  more: "更多",
  newChat: "新建对话",
  openApp: "打开 FtAi",
  quit: "退出 FtAi",
  running: "运行中",
};
const ICON_A = "data:image/png;base64,AAAA";
const ICON_B = "data:image/png;base64,BBBB";
/** 形状对、但解不出图的地址（Electron 解不出时给空图像）。 */
const BROKEN = "data:image/png;base64,";
const RECENT: TraySession[] = [
  { id: "r1", title: "最近 1", project: "项目 A" },
  { id: "r2", title: "最近 2", project: "" },
];
const RUNNING: TraySession[] = [
  { id: "s1", title: "整理周报", project: "项目 A" },
  { id: "s2", title: "修复登录", project: "无项目" },
];
const COMPUTER_USE: TrayMenuSection = {
  id: "feature:computer-use",
  label: "电脑操控",
  icons: [ICON_A],
  items: [
    { kind: "action", id: "stop:s1", label: "停止使用 计算器", enabled: true },
    { kind: "session", sessionId: "s1", label: "打开对话：整理周报" },
  ],
  emptyLabel: "没有进行中的操控",
};

let win: ReturnType<typeof fakeMainWindow>;

beforeEach(() => {
  electronTray.reset();
  win = fakeMainWindow();
  const manager = new TrayManager({ getMainWindow: () => win as never, onQuit: vi.fn() });
  registerTrayIpc(manager);
});

async function sync(patch: Partial<TrayMenuPayload> = {}) {
  const payload: TrayMenuPayload = { labels: LABELS, sessions: RECENT, running: RUNNING, sections: [COMPUTER_USE], ...patch };
  expect(await invokeHandlerData(electronTray.handlers, trayIpc.syncMenu, payload)).toBe(true);
  return electronTray.template;
}

const labelsOf = (template: any[]) => template.map((item) => (item.type === "separator" ? "---" : item.label));
const indexOf = (template: any[], label: string) => {
  const index = template.findIndex((item) => item.label === label);
  expect(index, `菜单里要有「${label}」`).toBeGreaterThanOrEqual(0);
  return index;
};
/** 推给渲染进程的事件（通道名 + 载荷）。 */
const sent = () => win.webContents.send.mock.calls.map(([channel, ...payload]) => ({ channel, payload }));
/** 「最近」一组的截断规则：超过 40 字时留前 39 字加省略号（按字符算，不按 UTF-16 码元）。 */
const clip = (text: string) => (Array.from(text).length <= 40 ? text : `${Array.from(text).slice(0, 39).join("")}…`);

/** 分隔线不在开头结尾、不连着出现。 */
function expectTidySeparators(template: any[]) {
  const kinds = template.map((item) => item.type === "separator");
  expect(kinds[0], "不以分隔线开头").toBe(false);
  expect(kinds.at(-1), "不以分隔线结尾").toBe(false);
  expect(kinds.some((separator, index) => separator && kinds[index + 1]), "没有连续的分隔线").toBe(false);
}

describe("主进程托盘菜单：插件的块与「运行中」", () => {
  it("菜单从上到下：插件的块 → 「运行中」 → 最近对话 → 新对话 → 打开应用 → 退出", async () => {
    const template = await sync();
    const order = ["电脑操控", "运行中", "最近", "新建对话", "打开 FtAi", "退出 FtAi"].map((label) => indexOf(template, label));
    expect(order, labelsOf(template).join(" | ")).toEqual([...order].sort((a, b) => a - b));
    expect(indexOf(template, "电脑操控"), "插件的块在最上面").toBe(0);
    expectTidySeparators(template);
  });

  it("插件的一块是带子菜单的一行：子菜单按顺序列出各项，灰的点不了", async () => {
    const template = await sync({
      sections: [{ ...COMPUTER_USE, items: [...COMPUTER_USE.items, { kind: "action", id: "later", label: "以后再说", enabled: false }] }],
    });
    const row = template[indexOf(template, "电脑操控")];
    expect(Array.isArray(row.submenu), "这一行带子菜单").toBe(true);
    expect(row.submenu.map((item: any) => ({ label: item.label, enabled: item.enabled !== false }))).toEqual([
      { label: "停止使用 计算器", enabled: true },
      { label: "打开对话：整理周报", enabled: true },
      { label: "以后再说", enabled: false },
    ]);
  });

  it("没有项时，子菜单只有一项灰色、点不了的空状态", async () => {
    const template = await sync({ sections: [{ ...COMPUTER_USE, icons: [], items: [] }] });
    const row = template[indexOf(template, "电脑操控")];
    expect(row.submenu).toHaveLength(1);
    expect(row.submenu[0].label).toBe("没有进行中的操控");
    expect(row.submenu[0].enabled).toBe(false);
    expect(row.submenu[0].click).toBeUndefined();
  });

  it("点插件一块里的一项：把块 id 与项 id 原样推给渲染进程，不唤起主窗口", async () => {
    const odd = 'stop:s1/"<&>" 停止';
    const template = await sync({ sections: [{ ...COMPUTER_USE, items: [{ kind: "action", id: odd, label: "停止使用 计算器", enabled: true }] }] });
    template[indexOf(template, "电脑操控")].submenu[0].click();
    expect(sent()).toEqual([{ channel: trayIpc.sectionItem.channel, payload: [{ sectionId: "feature:computer-use", itemId: odd }] }]);
    expect(win.show, "是否唤起主窗口由插件决定").not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it("点会话项：与「运行中」的会话一样，唤起主窗口并打开那个对话，不回传插件的点击", async () => {
    const template = await sync({ running: [] });
    const item = template[indexOf(template, "电脑操控")].submenu.find((candidate: any) => candidate.label === "打开对话：整理周报");
    expect(item, "会话项按同步来的文字画").toBeDefined();
    item.click();
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(sent()).toEqual([{ channel: trayIpc.openSession.channel, payload: ["s1"] }]);
  });

  it("插件项文字超长：普通项与会话项都按「最近」一组的同一规则截到 40 字；正好 40 字不截", async () => {
    const long = "这是一段很长很长的文字，用来看托盘菜单里插件项的文字会不会按最近一组的规则截断，超过四十个字的部分不显示";
    const forty = "四十个字".repeat(10);
    const template = await sync({
      sessions: [{ id: "r-long", title: long, project: "" }],
      running: [],
      sections: [{ ...COMPUTER_USE, items: [
        { kind: "action", id: "long", label: long, enabled: true },
        { kind: "session", sessionId: "s1", label: `打开对话：${long}` },
        { kind: "action", id: "forty", label: forty, enabled: true },
      ] }],
    });
    const labels = template[indexOf(template, "电脑操控")].submenu.map((item: any) => item.label);
    expect(Array.from(forty)).toHaveLength(40);
    expect(labels).toEqual([clip(long), clip(`打开对话：${long}`), forty]);
    expect(Array.from(labels[0] as string)).toHaveLength(40);
    expect(labels[0], "与「最近」一组同一规则").toBe(template.find((item) => item.label?.startsWith("这是一段"))?.label);
  });

  it("两块插件：各占一行、按给的顺序；点哪一块的项只推那一块的 id", async () => {
    const other: TrayMenuSection = { id: "feature:beta", label: "Beta", icons: [], items: [{ kind: "action", id: "stop:s1", label: "B 项", enabled: true }], emptyLabel: "空" };
    const template = await sync({ sections: [COMPUTER_USE, other] });
    expect(indexOf(template, "电脑操控")).toBeLessThan(indexOf(template, "Beta"));
    expect(indexOf(template, "Beta")).toBeLessThan(indexOf(template, "运行中"));
    template[indexOf(template, "Beta")].submenu[0].click();
    expect(sent()).toEqual([{ channel: trayIpc.sectionItem.channel, payload: [{ sectionId: "feature:beta", itemId: "stop:s1" }] }]);
  });

  it("应用图标横排合成一张画在这一行左侧：每个 16 点见方、相邻隔 2 点；没有图标、或一个都解不出来时不画，这一行照常在", async () => {
    const iconOf = async (icons: string[]) => (await sync({ sections: [{ ...COMPUTER_USE, icons }] }))[0].icon;
    expect((await iconOf([ICON_A])).getSize()).toEqual({ width: 16, height: 16 });
    expect((await iconOf([ICON_A, ICON_B])).getSize(), "两个图标并排").toEqual({ width: 34, height: 16 });
    expect((await iconOf([BROKEN, ICON_B])).getSize(), "解不出的不画").toEqual({ width: 16, height: 16 });
    expect(await iconOf([])).toBeUndefined();
    expect(await iconOf([BROKEN]), "一个都解不出来时不画成空图").toBeUndefined();
    expect(await iconOf(["data:,not-an-image", "https://example.com/icon.png"]), "不是 data:image/ 地址的不解码").toBeUndefined();
    expect((await sync({ sections: [{ ...COMPUTER_USE, icons: [BROKEN] }] }))[0].submenu).toHaveLength(2);
  });

  it("图标只取前 3 个：每次同步给多少个都最多解码 3 次，解不出的不往后补", async () => {
    // 先建好托盘（第一次同步建托盘时菜单会多建一遍），之后每次同步建一遍菜单
    await sync({ sections: [] });
    const decoded = electron.nativeImage.createFromDataURL;
    decoded.mockClear();
    let template = await sync({ sections: [{ ...COMPUTER_USE, icons: [ICON_A, ICON_B, ICON_A, ICON_B, ICON_A] }] });
    expect(template[0].icon.getSize(), "3 个并排").toEqual({ width: 52, height: 16 });
    expect(decoded).toHaveBeenCalledTimes(3);

    decoded.mockClear();
    template = await sync({ sections: [{ ...COMPUTER_USE, icons: [...Array(50).fill(BROKEN), ICON_A] }] });
    expect(template[0].icon).toBeUndefined();
    expect(decoded).toHaveBeenCalledTimes(3);
  });

  it("插件块的形状不对：坏的块整块跳过、坏的项逐个跳过，其余照常画", async () => {
    const template = await sync({
      sections: [
        null,
        { id: "feature:broken", label: 42, icons: [], items: [], emptyLabel: "空" },
        { id: "feature:no-items", label: "没有项", icons: [], emptyLabel: "空" },
        {
          ...COMPUTER_USE,
          icons: "not-a-list",
          items: [
            null,
            { kind: "action", id: "no-label", enabled: true },
            { kind: "action", label: "没有 id", enabled: true },
            { kind: "link", id: "x", label: "认不出的类型" },
            ...COMPUTER_USE.items,
          ],
        },
      ] as unknown as TrayMenuSection[],
    });
    expect(labelsOf(template).slice(0, 2)).toEqual(["电脑操控", "---"]);
    expect(template[0].icon).toBeUndefined();
    expect(template[0].submenu.map((item: any) => item.label)).toEqual(["停止使用 计算器", "打开对话：整理周报"]);
  });

  it("「运行中」一组：标题行灰色，下面每个对话一行带项目；点了唤起主窗口并打开那个对话", async () => {
    const template = await sync({ sections: [] });
    const header = indexOf(template, "运行中");
    expect(template[header].enabled).toBe(false);
    const rows = template.slice(header + 1, header + 3);
    expect(rows.map((item) => ({ label: item.label, sublabel: item.sublabel }))).toEqual([
      { label: "整理周报", sublabel: "项目 A" },
      { label: "修复登录", sublabel: "无项目" },
    ]);
    rows[1].click();
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(sent()).toEqual([{ channel: trayIpc.openSession.channel, payload: ["s2"] }]);
  });

  it("没有对话在跑：没有「运行中」这一组；也没有插件块时，菜单与原来一样从最近对话开始", async () => {
    const template = await sync({ running: [], sections: [] });
    expect(template.some((item) => item.label === "运行中")).toBe(false);
    expect(labelsOf(template)).toEqual(["最近", "最近 1", "最近 2", "---", "新建对话", "打开 FtAi", "---", "退出 FtAi"]);
  });

  it("只有插件块、没有运行中与最近对话：分隔线整齐，固定项照常", async () => {
    const template = await sync({ running: [], sessions: [] });
    expect(indexOf(template, "电脑操控")).toBe(0);
    expect(template.some((item) => item.label === "运行中" || item.label === "最近")).toBe(false);
    for (const label of ["新建对话", "打开 FtAi", "退出 FtAi"]) indexOf(template, label);
    expectTidySeparators(template);
  });

  it("同步来的文案按语言整份替换：「运行中」标题跟着变", async () => {
    await sync();
    const template = await sync({ labels: { ...LABELS, running: "Running", recent: "Recent" } });
    indexOf(template, "Running");
    expect(template.some((item) => item.label === "运行中")).toBe(false);
  });

  it("主窗口已关掉时点插件的项：不出错，也不推送", async () => {
    const template = await sync();
    const item = template[indexOf(template, "电脑操控")].submenu[0];
    win.isDestroyed.mockReturnValue(true);
    win.webContents.isDestroyed.mockReturnValue(true);
    expect(() => item.click()).not.toThrow();
    expect(win.webContents.send).not.toHaveBeenCalled();
  });
});

describe("「最近」里去掉已在「运行中」的对话", () => {
  it("同一个对话在跑时只出现在「运行中」，不在「最近」里重复；不在跑时回到「最近」", async () => {
    const recent: TraySession[] = [{ id: "s1", title: "整理周报", project: "项目 A" }, ...RECENT];
    let template = await sync({ sessions: recent, running: [RUNNING[0]!], sections: [] });
    const recentStart = indexOf(template, LABELS.recent);
    const recentTitles = template.slice(recentStart + 1).filter((item) => item.click && item.label !== LABELS.newChat && item.label !== LABELS.openApp && item.label !== LABELS.quit).map((item) => item.label);
    expect(recentTitles).toEqual(["最近 1", "最近 2"]);
    expect(template.filter((item) => item.label === "整理周报")).toHaveLength(1);

    template = await sync({ sessions: recent, running: [], sections: [] });
    expect(template.filter((item) => item.label === "整理周报")).toHaveLength(1);
    expect(indexOf(template, "整理周报")).toBeGreaterThan(indexOf(template, LABELS.recent));
  });
});

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const setPlatform = (value: string) => Object.defineProperty(process, "platform", { ...realPlatform, value });
afterEach(() => { Object.defineProperty(process, "platform", realPlatform); });

/** 托盘最近一次换上的图标（没换过时为 undefined）。 */
const lastImage = () => fakeTray.setImage.mock.calls.at(-1)?.[0];
/** 建托盘时用的原图标。 */
const baseImage = () => vi.mocked(electron.Tray).mock.calls.at(-1)?.[0];
const active = (on: boolean): TrayMenuSection => ({ ...COMPUTER_USE, ...(on ? { active: true } : {}) });

describe("托盘图标上的进行中圆点（照 Codex 菜单栏图标旁的圆点）", () => {
  it("macOS：有插件块在进行中时，托盘图标换成右边带圆点的模板图（由系统按菜单栏深浅着色）；不再进行中时换回原图标", async () => {
    setPlatform("darwin");
    await sync({ sections: [active(false)] });
    expect(fakeTray.setImage, "开始没有进行中，不换图标").not.toHaveBeenCalled();

    await sync({ sections: [active(true)] });
    const dotted = lastImage();
    expect(dotted, "进行中要换图标").toBeDefined();
    expect(dotted).not.toBe(baseImage());
    expect(dotted!.isTemplateImage(), "仍是模板图，深浅交给系统").toBe(true);
    const base = baseImage()!.getSize();
    expect(dotted!.getSize().height, "高度与原图标一致").toBe(base.height);
    expect(dotted!.getSize().width, "右边多出圆点").toBeGreaterThan(base.width);

    await sync({ sections: [active(false)] });
    expect(lastImage(), "不再进行中换回原图标").toBe(baseImage());
  });

  it("状态没变时不重复换图标", async () => {
    setPlatform("darwin");
    await sync({ sections: [active(true)] });
    await sync({ sections: [active(true)] });
    await sync({ sections: [active(true)], sessions: [] });
    expect(fakeTray.setImage).toHaveBeenCalledTimes(1);
  });

  it("多块插件里任一块在进行中就带圆点", async () => {
    setPlatform("darwin");
    await sync({ sections: [{ ...active(false), id: "feature:other" }, active(true)] });
    expect(lastImage()?.isTemplateImage()).toBe(true);
    expect(lastImage()).not.toBe(baseImage());
  });

  it("不在 macOS 上：不换托盘图标", async () => {
    setPlatform("win32");
    await sync({ sections: [active(true)] });
    expect(fakeTray.setImage).not.toHaveBeenCalled();
  });
});
