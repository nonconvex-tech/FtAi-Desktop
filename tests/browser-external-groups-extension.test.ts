import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { hideAgentGlow, showAgentGlow } from "../apps/browser-extension/src/overlay";
import { readBrowserDocument } from "@shared/browser/agent/browser-read-script";
import { createFakeChrome, type FakeChrome } from "./helpers/fake-chrome-groups";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * 扩展侧的对话分组：分组边界由扩展强制，只操作本对话自己的标签页分组。
 */
const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const other = { conversationId: "session-2", title: "另一个对话" };

function setup(existing?: FakeChrome) {
  const f = existing ?? createFakeChrome();
  if (!existing) f.addWindow();
  // 构造时自己注册 tabs.onUpdated（真实扩展在 background 顶层构造，保证 worker 能被事件唤醒）
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const methods = createExtensionMethods(f.chrome, info, groups);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
  const numeric = (externalId: string) => Number(externalId.split(":")[2]);
  return { f, groups, methods, call, id, numeric };
}
const groupTitles = (f: FakeChrome) => f.chrome.tabGroups.update.mock.calls.map(([, props]) => props.title).filter(Boolean);
/** turn.end 由调试器会话处理，要用带 chrome.debugger 的假 Chrome；不调 turn.end 的用例用普通的假 Chrome。 */
function setupWithDebugger() {
  const f = createFakeDebuggerChrome();
  f.addWindow();
  return setup(f as unknown as FakeChrome);
}

describe("分组的建立与位置", () => {
  it("还没有分组时列表为空，也不会把用户自己的标签页列出来", async () => {
    const s = setup(); s.f.userTab("https://user.example/inbox");
    expect(await s.call("group.list", conv)).toEqual({ tabs: [] });
  });

  // 开页即算做事、分组名是「⏳ FtAi - 季度复盘」直到这一轮结束；新标签在后台新建（active: false），不抢用户的当前页
  it("第一次打开：在最近用过的普通窗口里后台新建标签页，建蓝色、展开、以对话标题命名的分组", async () => {
    const s = setup(); const windowId = [...s.f.windows.keys()][0];
    const result = await s.call("tabs.open", { ...conv, url: "https://a.example/report" });
    expect(result).toEqual({ tabId: expect.stringMatching(/^external:inst-a:\d+$/), url: "https://a.example/report", title: "页面 https://a.example/report" });
    expect(s.f.chrome.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ windowId, url: "https://a.example/report", active: false }));
    expect(s.f.chrome.windows.update, "不拉窗口到前面").not.toHaveBeenCalled();
    const [groupId] = [...s.f.groups.keys()];
    expect(s.f.groups.get(groupId)).toMatchObject({ windowId, color: "blue", collapsed: false, title: "⏳ FtAi - 季度复盘" });
    expect(s.f.tabs.get(s.numeric(result.tabId))?.groupId).toBe(groupId);
  });

  // ⏳ 一直保持到这一轮结束（turn.end）才换 ✅，不随单次请求结束换回
  it("干活期间分组名前缀是 ⏳，请求结束后仍是 ⏳，这一轮结束（turn.end）才换回 ✅", async () => {
    const s = setupWithDebugger();
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    expect(groupTitles(s.f)).toContain("⏳ FtAi - 季度复盘");
    expect(groupTitles(s.f).at(-1)).toBe("⏳ FtAi - 季度复盘");
    await s.call("turn.end", { conversationId: conv.conversationId, title: conv.title });
    expect(groupTitles(s.f).at(-1)).toBe("✅ FtAi - 季度复盘");
  });

  it("同一个对话再次打开时复用同一个分组；不同对话各有自己的分组", async () => {
    const s = setup();
    await s.call("tabs.open", { ...conv, url: "https://a.example/1" });
    await s.call("tabs.open", { ...conv, url: "https://a.example/2" });
    expect(s.f.groups.size).toBe(1);
    await s.call("tabs.open", { ...other, url: "https://b.example/" });
    expect(s.f.groups.size).toBe(2);
    expect((await s.call("group.list", conv)).tabs.map((tab: any) => tab.url)).toEqual(["https://a.example/1", "https://a.example/2"]);
  });

  // 新开的窗口不切到前台，不打断用户
  it("一个普通窗口都没有时，新开一个窗口放分组，窗口不切到前台", async () => {
    const f = createFakeChrome(); const s = setup(f);
    const result = await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    expect(f.chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ url: "https://a.example/", focused: false, type: "normal" }));
    expect(f.tabs.get(s.numeric(result.tabId))?.groupId).toBe([...f.groups.keys()][0]);
  });

  it("最近用过的窗口是隐身窗口时，改用普通窗口", async () => {
    const f = createFakeChrome(); const normal = f.addWindow(); f.addWindow({ incognito: true });
    const s = setup(f);
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    // 只锁放进哪个窗口；前后台由「第一次打开」那条锁（后台）
    expect(f.chrome.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ windowId: normal.id, url: "https://a.example/" }));
  });

  it("用户把分组拖到别的窗口后，新标签页跟着分组走", async () => {
    const s = setup();
    await s.call("tabs.open", { ...conv, url: "https://a.example/1" });
    const [group] = [...s.f.groups.values()];
    const second = s.f.addWindow();
    group.windowId = second.id;
    for (const tab of s.f.tabs.values()) if (tab.groupId === group.id) tab.windowId = second.id;
    await s.call("tabs.open", { ...conv, url: "https://a.example/2" });
    // 只锁放进哪个窗口；前后台由「第一次打开」那条锁（后台）
    expect(s.f.chrome.tabs.create).toHaveBeenLastCalledWith(expect.objectContaining({ windowId: second.id, url: "https://a.example/2" }));
  });

  it("用户手动关掉整个分组后，下次打开新建分组", async () => {
    const s = setup();
    await s.call("tabs.open", { ...conv, url: "https://a.example/1" });
    const [first] = [...s.f.groups.keys()];
    s.f.userClosesGroup(first);
    await s.call("tabs.open", { ...conv, url: "https://a.example/2" });
    expect([...s.f.groups.keys()]).not.toContain(first);
    expect(s.f.groups.size).toBe(1);
  });

  it("Chrome 重启后恢复出来的同名分组不再归 FtAi：列表为空，下次打开新建分组", async () => {
    const s = setup();
    await s.call("tabs.open", { ...conv, url: "https://a.example/1" });
    s.f.restartChrome();
    const [restored] = [...s.f.groups.keys()];
    expect(await s.call("group.list", conv)).toEqual({ tabs: [] });
    await s.call("tabs.open", { ...conv, url: "https://a.example/2" });
    expect(s.f.groups.size).toBe(2);
    expect(s.f.chrome.tabs.group).not.toHaveBeenLastCalledWith(expect.objectContaining({ groupId: restored }));
  });

  it("worker 重启（新的实例对象）后，靠 local 存储里的记录接着用原来的分组", async () => {
    const s = setup();
    await s.call("tabs.open", { ...conv, url: "https://a.example/1" });
    const again = setup(s.f);
    await again.call("tabs.open", { ...conv, url: "https://a.example/2" });
    expect(s.f.groups.size).toBe(1);
  });

  // 标题只在 ⏳ / ✅ 切换时刷新：
  // 只列标签页不改名；这一轮结束时用 turn.end 带来的标题，下一轮开始做事时用那次请求带来的标题
  it("分组名在 ⏳ / ✅ 切换时同步成当前的对话标题，只列标签页不改名", async () => {
    const s = setupWithDebugger();
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    await s.call("turn.end", { conversationId: conv.conversationId, title: conv.title });
    await s.call("group.list", { ...conv, title: "改过名的对话" });
    expect([...s.f.groups.values()][0].title).toBe("✅ FtAi - 季度复盘");
    await s.call("tabs.open", { ...conv, title: "改过名的对话", url: "https://a.example/2" });
    expect([...s.f.groups.values()][0].title).toBe("⏳ FtAi - 改过名的对话");
  });
});

describe("分组边界", () => {
  it("用户自己的标签页（不在分组里）：读、导航、关闭一律拒绝，而且不碰页面", async () => {
    const s = setup(); const mine = s.f.userTab("https://user.example/inbox");
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.chrome.tabs.update.mockClear(); s.f.chrome.scripting.executeScript.mockClear();
    await expect(s.call("tabs.read", { ...conv, tabId: s.id(mine), expectedOrigin: "https://user.example" })).rejects.toMatchObject({ code: "tab_not_in_group" });
    await expect(s.call("tabs.close", { ...conv, tabId: s.id(mine) })).rejects.toMatchObject({ code: "tab_not_in_group" });
    expect(s.f.chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(s.f.chrome.tabs.update).not.toHaveBeenCalled();
    expect(s.f.chrome.tabs.remove).not.toHaveBeenCalled();
    expect(s.f.chrome.tabs.ungroup).not.toHaveBeenCalled();
  });

  it("别的对话分组里的标签页，对本对话来说也在分组外", async () => {
    const s = setup();
    const theirs = await s.call("tabs.open", { ...other, url: "https://b.example/" });
    await expect(s.call("tabs.read", { ...conv, tabId: theirs.tabId, expectedOrigin: "https://b.example" })).rejects.toMatchObject({ code: "tab_not_in_group" });
  });

  it("分组里的标签页被关掉后再读，返回标签页不存在（而不是不在分组里）", async () => {
    const s = setup();
    const opened = await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    await s.f.chrome.tabs.remove(s.numeric(opened.tabId));
    await expect(s.call("tabs.read", { ...conv, tabId: opened.tabId, expectedOrigin: "https://a.example" })).rejects.toMatchObject({ code: "tab_not_found" });
  });

  it("manifest 申请标签页分组权限与调试器权限", () => {
    const manifest = JSON.parse(readFileSync("apps/browser-extension/manifest.json", "utf8"));
    expect(manifest.permissions).toContain("tabGroups");
    expect(manifest.permissions).toContain("debugger");
    // target=_blank 的新标签页靠 webNavigation.onCreatedNavigationTarget 判断来源
    expect(manifest.permissions).toContain("webNavigation");
  });

  it("旧 Chrome 实例的标签页 ID 仍返回标签页不存在，即使数字 ID 恰好和分组里的标签页相同", async () => {
    // Chrome 重启会复用数字 ID：旧实例里的 100 号和现在分组里的 100 号不是同一个页面
    const s = setup();
    const opened = await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.chrome.tabs.get.mockClear();
    const reused = `external:old-instance:${s.numeric(opened.tabId)}`;
    await expect(s.call("tabs.read", { ...conv, tabId: reused, expectedOrigin: "https://a.example" })).rejects.toMatchObject({ code: "tab_not_found" });
    expect(s.f.chrome.tabs.get).not.toHaveBeenCalled();
  });
});

describe("用户拖进分组", () => {
  it("拖进来后能列出，并标出拖进来时的站点；拖出去后立即读不到", async () => {
    const s = setup(); const mine = s.f.userTab("https://user.example/inbox");
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    const [groupId] = [...s.f.groups.keys()];
    s.f.dragIntoGroup(mine, groupId);
    const listed = (await s.call("group.list", conv)).tabs.find((tab: any) => tab.id === s.id(mine));
    expect(listed).toEqual({ id: s.id(mine), title: "页面 https://user.example/inbox", url: "https://user.example/inbox", handedOverOrigin: "https://user.example" });
    expect(await s.call("tabs.read", { ...conv, tabId: s.id(mine), expectedOrigin: "https://user.example" })).toMatchObject({ text: "正文" });
    s.f.dragOut(mine);
    expect((await s.call("group.list", conv)).tabs.map((tab: any) => tab.id)).not.toContain(s.id(mine));
    await expect(s.call("tabs.read", { ...conv, tabId: s.id(mine), expectedOrigin: "https://user.example" })).rejects.toMatchObject({ code: "tab_not_in_group" });
  });

  it("拖进来以后页面跳到别的站点：地址是新的，拖入时的站点保持不变", async () => {
    const s = setup(); const mine = s.f.userTab("https://user.example/inbox");
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]);
    s.f.userNavigates(mine, "https://other.example/x");
    const listed = (await s.call("group.list", conv)).tabs.find((tab: any) => tab.id === s.id(mine));
    expect(listed).toMatchObject({ url: "https://other.example/x", handedOverOrigin: "https://user.example" });
  });

  it("worker 休眠漏掉拖入事件时，列表时按当前站点补认为拖入", async () => {
    const s = setup(); const mine = s.f.userTab("https://user.example/inbox");
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0], false);
    const listed = (await s.call("group.list", conv)).tabs.find((tab: any) => tab.id === s.id(mine));
    expect(listed).toMatchObject({ handedOverOrigin: "https://user.example" });
  });

  it("FtAi 自己开的标签页没有拖入站点", async () => {
    const s = setup();
    const opened = await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    expect((await s.call("group.list", conv)).tabs).toEqual([{ id: opened.tabId, title: "页面 https://a.example/", url: "https://a.example/", handedOverOrigin: null }]);
  });
});

describe("关闭与收尾", () => {
  it("关闭 FtAi 开的标签页是真的关掉；关闭用户拖进来的只是移出分组", async () => {
    const s = setup(); const mine = s.f.userTab("https://user.example/inbox");
    const opened = await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]);
    expect(await s.call("tabs.close", { ...conv, tabId: opened.tabId })).toEqual({ tabId: opened.tabId, result: "closed" });
    expect(s.f.tabs.has(s.numeric(opened.tabId))).toBe(false);
    expect(await s.call("tabs.close", { ...conv, tabId: s.id(mine) })).toEqual({ tabId: s.id(mine), result: "released" });
    expect(s.f.tabs.get(mine)).toMatchObject({ groupId: -1, url: "https://user.example/inbox" });
  });

  it("收掉整个分组：关掉 FtAi 开的、释放用户拖进来的，并清掉记录", async () => {
    const s = setup(); const mine = s.f.userTab("https://user.example/inbox");
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]);
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 1, released: 1 });
    expect(s.f.tabs.get(mine)).toMatchObject({ groupId: -1 });
    expect(s.f.groups.size).toBe(0);
    expect(await s.call("group.list", conv)).toEqual({ tabs: [] });
    expect(JSON.stringify(s.f.local)).not.toContain(conv.conversationId);
  });

  it("分组已经不在时收尾不报错，只清掉记录", async () => {
    const s = setup();
    await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.userClosesGroup([...s.f.groups.keys()][0]);
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 0, released: 0 });
    expect(JSON.stringify(s.f.local)).not.toContain(conv.conversationId);
  });
});

describe("导航与读取", () => {
  // 按网址导航、前进后退都走调试器，协议 5 删掉了 tabs.navigate
  it("tabs.navigate 方法已不存在（按网址导航、前进后退都走调试器）", async () => {
    const s = setup();
    await s.call("tabs.open", { ...conv, url: "https://a.example/1" });
    expect(s.methods).not.toHaveProperty("tabs.navigate");
    expect(Object.keys(s.methods)).not.toContain("tabs.navigate");
  });

  // 光晕按标签：本轮第一次碰到起一直亮，读完不撤，到这一轮结束（turn.end）才撤
  it("读取分组里的标签页：先预检站点权限再读取，读完光晕不撤，这一轮结束才撤", async () => {
    const s = setupWithDebugger();
    const opened = await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.chrome.scripting.executeScript.mockClear();
    const result = await s.call("tabs.read", { ...conv, tabId: opened.tabId, expectedOrigin: "https://a.example" });
    expect(result).toEqual({ tabId: opened.tabId, url: "https://a.example/", title: "页面 https://a.example/", text: "正文", truncated: false });
    expect(s.f.chrome.permissions.contains).toHaveBeenCalledWith({ origins: ["https://a.example/*"] });
    const funcs = s.f.chrome.scripting.executeScript.mock.calls.map(([injection]) => injection.func);
    expect(funcs).toContain(readBrowserDocument);
    expect(funcs).not.toContain(hideAgentGlow);
    s.f.chrome.scripting.executeScript.mockClear();
    await s.call("turn.end", { conversationId: conv.conversationId, title: conv.title });
    expect(s.f.chrome.scripting.executeScript.mock.calls.map(([injection]) => injection.func)).toContain(hideAgentGlow);
  });

  // 读取失败时一轮之内仍一直 ⏳、光晕不撤，turn.end 才换 ✅
  it("页面已经跳到别的站点时返回 page_navigated；这一轮还没结束，分组名仍是 ⏳", async () => {
    const s = setup();
    const opened = await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.chrome.scripting.executeScript.mockClear(); s.f.chrome.tabGroups.update.mockClear();
    s.f.userNavigates(s.numeric(opened.tabId), "https://other.example/");
    await expect(s.call("tabs.read", { ...conv, tabId: opened.tabId, expectedOrigin: "https://a.example" })).rejects.toMatchObject({ code: "page_navigated" });
    expect([...s.f.groups.values()][0].title).toBe("⏳ FtAi - 季度复盘");
    expect(groupTitles(s.f).filter((title) => title.startsWith("✅"))).toEqual([]);
  });

  // 光晕到这一轮结束才撤：读取出错不撤，turn.end 时撤
  it("读取出错时光晕不撤，这一轮结束（turn.end）时撤掉", async () => {
    const s = setupWithDebugger();
    const opened = await s.call("tabs.open", { ...conv, url: "https://a.example/" });
    s.f.chrome.scripting.executeScript.mockClear();
    s.f.pages.set("https://a.example/", { contentType: "application/pdf" });
    await expect(s.call("tabs.read", { ...conv, tabId: opened.tabId, expectedOrigin: "https://a.example" })).rejects.toMatchObject({ code: "page_not_readable" });
    expect(s.f.chrome.scripting.executeScript.mock.calls.map(([injection]) => injection.func)).not.toContain(hideAgentGlow);
    await s.call("turn.end", { conversationId: conv.conversationId, title: conv.title });
    expect(s.f.chrome.scripting.executeScript.mock.calls.at(-1)?.[0].func).toBe(hideAgentGlow);
  });
});

describe("光晕覆盖层", () => {
  it("两个注入函数自包含：重复显示不叠加，隐藏后移除", () => {
    // 通过 toString 重建，确认不依赖模块作用域（注入时就是这样执行的）
    const show = new Function(`return (${showAgentGlow.toString()})`)() as () => void;
    const hide = new Function(`return (${hideAgentGlow.toString()})`)() as () => void;
    const nodes = new Map<string, { id: string; remove: () => void; attachShadow: () => { innerHTML: string } }>();
    const fakeDocument = {
      getElementById: (id: string) => nodes.get(id) ?? null,
      createElement: () => {
        const node = { id: "", remove: () => nodes.delete(node.id), attachShadow: () => ({ innerHTML: "" }), style: {} as Record<string, string>, setAttribute() {} };
        return node;
      },
      documentElement: { appendChild: (node: { id: string }) => { nodes.set(node.id, node as never); } },
    };
    const previous = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = fakeDocument;
    try {
      show(); show();
      expect(nodes.size).toBe(1);
      hide();
      expect(nodes.size).toBe(0);
    } finally {
      (globalThis as { document?: unknown }).document = previous;
    }
  });
});
