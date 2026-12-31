import { afterEach, describe, expect, it, vi } from "vitest";
import { panelsFixture } from "./helpers/react-panels";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach((fn) => fn());
  vi.unstubAllGlobals();
});

describe("自动关闭下载标签时的面板焦点与持久化行为", () => {
  it("从标签 B 弹出的下载标签 D 自动关闭后回到 B，而不是跳到末尾的 C", async () => {
    const { app, panels } = await panelsFixture(cleanup);
    const tabA = app.browserRuntime.openUserTab("a", "https://example.com/a")!;
    const tabB = app.browserRuntime.openUserTab("a", "https://example.com/b")!;
    const tabC = app.browserRuntime.openUserTab("a", "https://example.com/c")!;
    const tabD = app.browserRuntime.openUserTab("a", "https://example.com/file.csv", { openerId: tabB.id })!;

    expect(panels.current().side.map((tab) => tab.id)).toEqual([tabA.id, tabB.id, tabD.id, tabC.id]);
    expect(panels.current().sideActive).toBe(tabD.id);

    app.browserRuntime.closeTab(tabD.id);

    expect(panels.current().open).toBe(true);
    expect(panels.current().side.map((tab) => tab.id)).toEqual([tabA.id, tabB.id, tabC.id]);
    expect(panels.current().sideActive).toBe(tabB.id);
  });

  it("启动恢复时右栏原本收起，旧下载标签被自动关闭后右栏保持收起", async () => {
    const { app, panels } = await panelsFixture(cleanup, {
      scopes: {
        "chat:a": {
          tabs: [
            { kind: "browser", id: "browser:page1", url: "https://example.com/page", title: "Page" },
            { kind: "browser", id: "browser:csv1", url: "https://example.com/report.csv", title: "" },
          ],
          activeIndex: 1,
        },
      },
      openScopes: [],
    });

    expect(panels.current().open).toBe(false);
    expect(panels.current().side.map((tab) => tab.id)).toEqual(["browser:page1", "browser:csv1"]);

    app.browserRuntime.closeTab("browser:csv1");

    expect(panels.current().open).toBe(false);
    expect(panels.current().side.map((tab) => tab.id)).toEqual(["browser:page1"]);
  });

  it("正在查看审阅标签时，后台自动关闭旧下载标签不会把选中切到网页", async () => {
    const { app, panels } = await panelsFixture(cleanup, {
      scopes: {
        "chat:a": {
          tabs: [
            { kind: "review" },
            { kind: "browser", id: "browser:page1", url: "https://example.com/page", title: "Page" },
            { kind: "browser", id: "browser:csv1", url: "https://example.com/report.csv", title: "" },
          ],
          activeIndex: 0,
        },
      },
      openScopes: ["chat:a"],
    });

    const reviewTab = panels.current().side.find((tab) => tab.kind === "review")!;
    expect(panels.current().open).toBe(true);
    expect(panels.current().sideActive).toBe(reviewTab.id);

    app.browserRuntime.closeTab("browser:csv1");

    expect(panels.current().open).toBe(true);
    expect(panels.current().sideActive).toBe(reviewTab.id);
    expect(panels.current().side.map((tab) => tab.id)).not.toContain("browser:csv1");
  });

  it("暂缓关闭的唯一活跃下载占位标签不会写入持久化快照", async () => {
    const { app, panels, prefs } = await panelsFixture(cleanup);
    const tab = app.browserRuntime.openUserTab("a", "https://example.com/large.csv")!;
    const prev = app.browserRuntime.store.getState().tabs.get(tab.id)!;
    app.browserRuntime.store.setState({
      tabs: new Map(app.browserRuntime.store.getState().tabs).set(tab.id, {
        ...prev,
        pendingDownloadId: "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60",
      }),
    });

    // 触发一次作用域持久化并等微任务落盘
    panels.setSideOpen(false);
    await Promise.resolve();

    const lastWrite = prefs.writeScopes.mock.calls.at(-1)?.[0] as Record<string, { tabs?: unknown[] }> | undefined;
    expect(lastWrite?.["chat:a"]?.tabs).toEqual([]);
  });
});
