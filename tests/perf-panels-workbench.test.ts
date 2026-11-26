// @vitest-environment jsdom
import { act, createElement as h, Profiler, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewPanel } from "@/components/react/panels/ReviewPanel";
import { SourceText, DiffContent } from "@/components/react/panels/SourceText";
import { FilePanel } from "@/components/react/panels/Files";
import { DocumentPreview } from "@/components/react/panels/DocumentPreview";
import { PanelWorkspace } from "@/components/react/panels/PanelWorkspace";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { ShellProvider } from "@/composables/react/useShell";
import { createApplication } from "@/stores/react/application";
import { createFeatureRegistry } from "@/stores/react/features";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createShell } from "@/stores/react/shell";
import { normalizeChangeViewOptions } from "@/lib/change-view-options";
import * as changeDisplay from "@/lib/change-display";
import type { DocumentPreview as Preview } from "@/services/document-preview.service";
import { hostSession } from "./helpers/react-application";
import { workbenchFixture } from "./helpers/react-workbench";
import { renderFixture, settleRender } from "./helpers/react-render";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/platform-info", () => ({ isMac: true, isWindows: false }));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("ReviewPanel 全部折叠卸载与增量统计", () => {
  it("折叠全部文件时彻底卸载 DiffContent，且单文件加载增量更新 stats 不触发全量 O(F^2) 重算", async () => {
    const w = workbenchFixture();
    const read = w.mocks.preferences.read;
    w.mocks.preferences.read = () =>
      ({ ...read(), scope: "unstaged" }) as ReturnType<typeof read>;

    const files = Array.from({ length: 6 }, (_, i) => ({
      path: `src/file-${i + 1}.ts`,
      oldPath: null,
      indexStatus: " ",
      worktreeStatus: "M",
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
    }));
    w.mocks.git.statusPage.mockResolvedValue({
      repoRoot: "/repo",
      branch: "main",
      total: files.length,
      nextOffset: null,
      changes: files,
    } as never);
    w.mocks.git.diff.mockImplementation(
      async (_cwd: string, path: string) =>
        `@@ -1 +1,2 @@\n-old ${path}\n+new ${path}\n+extra ${path}\n`,
    );
    w.mocks.git.fileVersions.mockImplementation(
      async (_cwd: string, path: string) => ({
        old: {
          exists: true,
          text: `old ${path}\n`,
          base64: null,
          mimeType: null,
          tooLarge: false,
        },
        new: {
          exists: true,
          text: `new ${path}\nextra ${path}\n`,
          base64: null,
          mimeType: null,
          tooLarge: false,
        },
      }),
    );

    const diffStatsSpy = vi.spyOn(changeDisplay, "diffStats");
    const f = await renderFixture({
      ...w,
      services: { ...w.services, workbench: w.workbench },
    });
    cleanups.push(f.dispose);

    f.events.sessions.emit({
      ready: true,
      sessions: [hostSession("s1", { projectId: "p1", cwd: "/repo" })],
      sideChats: [],
    });
    f.app.workspace.store.setState({
      projects: [{ id: "p1", name: "repo", folderPath: "/repo" } as never],
    });

    await f.render(
      h(ReviewPanel, {
        tab: { id: "review:1", kind: "review", ownerId: "s1" },
        visible: true,
      }),
    );
    await vi.waitFor(() => {
      expect(f.el.querySelectorAll("[data-review-row]").length).toBeGreaterThanOrEqual(
        files.length * 2,
      );
    });

    // 增量统计：6 个文件各自只算 1 次 diffStats，而不是 O(F^2) = 21 次。
    expect(diffStatsSpy).toHaveBeenCalledTimes(files.length);
    const toolbar = f.el.querySelector("header.page-toolbar")!;
    expect(toolbar.textContent).toContain(`+${files.length * 2}−${files.length}`);

    // 点击「全部折叠」：即使 state.contents 已有 6 个文件缓存，也必须彻底卸载所有 DiffContent。
    const collapseAllBtn = f.el.querySelector<HTMLButtonElement>(
      `button[aria-label="${f.app.foundation.messages.t("changes.header.collapseAll")}"]`,
    )!;
    expect(collapseAllBtn).toBeTruthy();
    await act(async () => {
      collapseAllBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(f.el.querySelectorAll("[data-review-row]").length).toBe(0);
    for (const body of f.el.querySelectorAll("[data-review-body]")) {
      expect(body.children.length).toBe(0);
    }
  });

  it("视口窗口化开启时只按需加载视口邻域内展开的条目，不无条件预加载视口外文件", async () => {
    const w = workbenchFixture();
    const read = w.mocks.preferences.read;
    w.mocks.preferences.read = () =>
      ({ ...read(), scope: "unstaged" }) as ReturnType<typeof read>;

    const files = Array.from({ length: 10 }, (_, i) => ({
      path: `src/f-${i + 1}.ts`,
      oldPath: null,
      indexStatus: " ",
      worktreeStatus: "M",
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
    }));
    w.mocks.git.statusPage.mockResolvedValue({
      repoRoot: "/repo",
      branch: "main",
      total: files.length,
      nextOffset: null,
      changes: files,
    } as never);
    w.mocks.git.diff.mockResolvedValue("@@ -1 +1 @@\n-a\n+b\n");
    w.mocks.git.fileVersions.mockResolvedValue({
      old: { exists: true, text: "a\n", base64: null, mimeType: null, tooLarge: false },
      new: { exists: true, text: "b\n", base64: null, mimeType: null, tooLarge: false },
    });

    const f = await renderFixture({
      ...w,
      services: { ...w.services, workbench: w.workbench },
    });
    cleanups.push(f.dispose);

    // 模拟真实视口高度（clientHeight > 0）与受控 IntersectionObserver，只把前 2 项放进视口。
    const observed: Element[] = [];
    let ioCallback: IntersectionObserverCallback | null = null;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          ioCallback = cb;
        }
        observe(el: Element) {
          observed.push(el);
        }
        disconnect() {}
      },
    );
    const origDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute("data-review-scroll")) return 500;
        return origDesc?.get?.call(this) ?? 0;
      },
    });
    cleanups.push(async () => {
      if (origDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", origDesc);
    });

    f.events.sessions.emit({
      ready: true,
      sessions: [hostSession("s1", { projectId: "p1", cwd: "/repo" })],
      sideChats: [],
    });
    f.app.workspace.store.setState({
      projects: [{ id: "p1", name: "repo", folderPath: "/repo" } as never],
    });

    await f.render(
      h(ReviewPanel, {
        tab: { id: "review:2", kind: "review", ownerId: "s1" },
        visible: true,
      }),
    );
    await settleRender();
    expect(observed.length).toBe(10);

    await act(async () => {
      ioCallback?.(
        observed.map(
          (target, i) =>
            ({ target, isIntersecting: i < 2 }) as IntersectionObserverEntry,
        ),
        {} as IntersectionObserver,
      );
    });
    await settleRender();

    // 仅前 2 个视口内文件发起了 git.diff，其余 8 个视口外文件未被预加载。
    const loadedPaths = new Set(w.mocks.git.diff.mock.calls.map((call) => call[1]));
    expect(loadedPaths.size).toBe(2);
    expect(loadedPaths.has("src/f-1.ts")).toBe(true);
    expect(loadedPaths.has("src/f-2.ts")).toBe(true);
  });
});

describe("SourceText 与 DiffRows 视口行级虚拟化与单锚点委托按钮", () => {
  it("大行数 SourceText 在有限高度容器内仅挂载窗口行，滚动与 scrollToLine 准确跳转", async () => {
    const w = workbenchFixture();
    const f = await renderFixture({
      ...w,
      services: { ...w.services, workbench: w.workbench },
    });
    cleanups.push(f.dispose);
    f.events.sessions.emit({
      ready: true,
      sessions: [hostSession("a")],
      sideChats: [],
    });

    const totalLines = 1500;
    const text = Array.from(
      { length: totalLines },
      (_, i) => `const line_${i + 1} = ${i + 1};`,
    ).join("\n");

    const origDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains("overflow-auto")) return 400;
        return origDesc?.get?.call(this) ?? 0;
      },
    });
    cleanups.push(async () => {
      if (origDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", origDesc);
    });

    await f.render(
      h(SourceText, {
        path: "/big.ts",
        text,
        ownerId: "a",
        visible: true,
      }),
    );

    const initialRows = f.el.querySelectorAll("[data-source-line]");
    expect(initialRows.length).toBeGreaterThan(0);
    expect(initialRows.length).toBeLessThanOrEqual(140);
    expect(f.el.querySelector('[data-source-line="1"]')).toBeTruthy();
    expect(f.el.querySelector('[data-source-line="1200"]')).toBeNull();
    expect(f.el.querySelector('[data-virtual-spacer="bottom"]')).toBeTruthy();

    // 向下滚动到第 600 行附近，窗口随之滑动，挂载行数仍保持常量级。
    const scrollHost = f.el.querySelector<HTMLElement>(".overflow-auto")!;
    await act(async () => {
      scrollHost.scrollTop = 600 * 20;
      scrollHost.dispatchEvent(new Event("scroll"));
    });
    const scrolledRows = f.el.querySelectorAll("[data-source-line]");
    expect(scrolledRows.length).toBeGreaterThan(0);
    expect(scrolledRows.length).toBeLessThanOrEqual(140);
    expect(f.el.querySelector('[data-source-line="605"]')).toBeTruthy();
    expect(f.el.querySelector('[data-source-line="1"]')).toBeNull();
    expect(f.el.querySelector('[data-virtual-spacer="top"]')).toBeTruthy();

    // 通过 line + revealSeq 跳转至第 1200 行：目标行挂载、标为光标行且调用 scrollIntoView。
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    await f.render(
      h(SourceText, {
        path: "/big.ts",
        text,
        ownerId: "a",
        visible: true,
        line: 1200,
        revealSeq: 1,
      }),
    );
    const targetRow = f.el.querySelector<HTMLElement>('[data-source-line="1200"]');
    expect(targetRow).toBeTruthy();
    expect(targetRow!.className).toContain("bg-accent/50");
    expect(scrollIntoViewSpy).toHaveBeenCalled();
  });

  it("大 DiffRows 在有限高度容器内仅挂载窗口行，且默认零隐藏按钮、悬停才挂载单个评论按钮", async () => {
    const w = workbenchFixture();
    const f = await renderFixture({
      ...w,
      services: { ...w.services, workbench: w.workbench },
    });
    cleanups.push(f.dispose);
    f.events.sessions.emit({
      ready: true,
      sessions: [hostSession("a")],
      sideChats: [],
    });

    const total = 800;
    const diffLines = Array.from({ length: total }, (_, i) => `+added line ${i + 1}`);
    const diff = `@@ -0,0 +1,${total} @@\n${diffLines.join("\n")}\n`;
    const options = {
      ...normalizeChangeViewOptions(null),
      richPreview: false,
      loadFullFiles: false,
      wordDiffs: false,
    };

    const origDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute("data-review-scroll")) return 360;
        return origDesc?.get?.call(this) ?? 0;
      },
    });
    cleanups.push(async () => {
      if (origDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", origDesc);
    });

    await f.render(
      h(
        "div",
        { "data-review-scroll": "", style: { height: "360px", overflowY: "auto" } },
        h(DiffContent, {
          path: "/large-diff.ts",
          before: null,
          after: null,
          diff,
          ownerId: "a",
          scopeId: "git:/repo:unstaged:",
          visible: true,
          options,
        }),
      ),
    );

    const mountedRows = f.el.querySelectorAll("[data-review-row]");
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThanOrEqual(120);
    expect(f.el.querySelector('[data-review-row="0"]')).toBeTruthy();
    expect(f.el.querySelector('[data-review-row="700"]')).toBeNull();
    expect(f.el.querySelector('[data-virtual-spacer="bottom"]')).toBeTruthy();

    // 默认未悬停时，整个 DiffRows 中不应存在每行常驻的隐藏评论 <button>。
    expect(f.el.querySelectorAll("[data-review-row] button").length).toBe(0);

    // 悬停到第 5 行（index=4）时，仅渲染 1 个带准确 aria-label 的评论按钮。
    const row5 = f.el.querySelector<HTMLElement>('[data-review-row="4"]')!;
    await act(async () => {
      row5.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const addButtons = f.el.querySelectorAll<HTMLButtonElement>(
      "[data-review-row] button",
    );
    expect(addButtons.length).toBe(1);
    expect(addButtons[0]!.getAttribute("aria-label")).toBe(
      f.app.foundation.messages.t("changes.reviewComment.addLine", {
        side: "R",
        line: 5,
      }),
    );

    // 通过键盘触发该按钮（detail === 0）可正常打开行内新建评论卡。
    await act(async () => {
      addButtons[0]!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, detail: 0 }),
      );
    });
    expect(f.el.querySelector("textarea")).toBeTruthy();

    // 滚动到第 500 行附近，窗口正确滑动且 DOM 数量维持常量级。
    const scroller = f.el.querySelector<HTMLElement>("[data-review-scroll]")!;
    await act(async () => {
      scroller.scrollTop = 500 * 18;
      scroller.dispatchEvent(new Event("scroll"));
    });
    const rowsAfterScroll = f.el.querySelectorAll("[data-review-row]");
    expect(rowsAfterScroll.length).toBeGreaterThan(0);
    expect(rowsAfterScroll.length).toBeLessThanOrEqual(120);
    expect(f.el.querySelector('[data-review-row="505"]')).toBeTruthy();
    expect(f.el.querySelector('[data-review-row="0"]')).toBeNull();
  });
});

describe("隐藏标签惰性加载与 PanelWorkspace 跨会话 LRU", () => {
  it("隐藏态 FilePanel 不发 files.read / listDir / launcher.targets，切换可见后立即加载", async () => {
    const w = workbenchFixture();
    w.mocks.files.read.mockResolvedValue({
      exists: true,
      isFile: true,
      isDirectory: false,
      tooLarge: false,
      sizeBytes: 12,
      text: "hello world",
      mimeType: "text/plain",
      base64: null,
    });
    const f = await renderFixture({
      ...w,
      services: { ...w.services, workbench: w.workbench },
    });
    cleanups.push(f.dispose);
    f.events.sessions.emit({
      ready: true,
      sessions: [hostSession("a", { cwd: "/repo" })],
      sideChats: [],
    });

    const tab = {
      id: "file:1",
      kind: "file" as const,
      ownerId: "a",
      path: "/repo/a.ts",
    };

    // 首次挂载但 visible=false：全部重 IO（读文件、列目录、查询外部打开目标）均不得触发。
    await f.render(h(FilePanel, { tab, visible: false }));
    await settleRender();
    expect(w.mocks.files.read).not.toHaveBeenCalled();
    expect(w.mocks.tree.listDir).not.toHaveBeenCalled();
    expect(w.mocks.launcher.targets).not.toHaveBeenCalled();

    // 变为 visible=true 后立即触发加载并渲染文件内容。
    await f.render(h(FilePanel, { tab, visible: true }));
    await vi.waitFor(() => {
      expect(w.mocks.files.read).toHaveBeenCalledWith("/repo/a.ts");
      expect(w.mocks.tree.listDir).toHaveBeenCalled();
      expect(w.mocks.launcher.targets).toHaveBeenCalledWith("/repo/a.ts");
    });
    expect(f.el.textContent).toContain("hello world");
  });

  it("隐藏态 DocumentPreview 不触发 documents.open，变为可见后立即打开", async () => {
    const w = workbenchFixture();
    const closed = vi.fn();
    w.mocks.documents.open.mockResolvedValue({
      kind: "pdf",
      renderable: true,
      pages: [{ number: 1, widthPt: 595, heightPt: 842 }],
      render: vi.fn(async () => []),
      close: closed,
    } as Preview);
    const f = await renderFixture({
      ...w,
      services: { ...w.services, workbench: w.workbench },
    });
    cleanups.push(f.dispose);
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );

    await f.render(h(DocumentPreview, { path: "/doc.pdf", visible: false }));
    await settleRender();
    expect(w.mocks.documents.open).not.toHaveBeenCalled();

    await f.render(h(DocumentPreview, { path: "/doc.pdf", visible: true }));
    await vi.waitFor(() => {
      expect(w.mocks.documents.open).toHaveBeenCalledTimes(1);
      expect(w.mocks.documents.open.mock.calls[0]![0]).toBe("/doc.pdf");
    });
  });

  it("PanelWorkspace 跨会话后台静态面板按 LRU 上限淘汰，始终保活当前会话与浏览器/编辑态作用域", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));

    const w = workbenchFixture();
    w.services.workbench = w.workbench;
    const app = createApplication(w.services);
    await app.ready;
    const sessionIds = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];
    w.events.sessions.emit({
      ready: true,
      sessions: sessionIds.map((id) => hostSession(id, { cwd: `/repo/${id}` })),
      sideChats: [],
    });

    const registry = createFeatureRegistry();
    const features = createFeatureHost(registry, app);
    const shell = createShell(app, features);
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      shell.dispose();
      features.dispose();
      registry.dispose();
      app.dispose();
      el.remove();
    });

    const view = {
      key: "chat",
      panels: true,
      bottomPanels: true,
    } as never;

    await act(async () => {
      root.render(
        h(
          StrictMode,
          null,
          h(
            ApplicationProvider,
            { application: app },
            h(
              CoreMessagesProvider,
              { messages: app.foundation.messages },
              h(
                ShellProvider,
                { shell },
                h(
                  TooltipProvider,
                  null,
                  h(
                    Profiler,
                    { id: "pw", onRender: () => {} },
                    h(PanelWorkspace, { view, hidden: false }, h("div", null, "main")),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    });
    await act(async () => {
      shell.panels.setSize(1200, 800, 0, 0);
    });

    // s1 打开一个审阅标签并标记为正在编辑（未提交评论/提交信息），s2 打开一个浏览器标签，s3..s8 打开纯静态文件标签。
    await act(async () => {
      app.workspace.selectSession("s1");
      shell.panels.openReview("s1");
    });
    const releaseEditing = app.workbench!.markReviewEditing("s1");
    cleanups.push(async () => releaseEditing());

    await act(async () => {
      app.workspace.selectSession("s2");
      shell.panels.openBrowser("side");
    });

    for (const id of ["s3", "s4", "s5", "s6", "s7", "s8"]) {
      await act(async () => {
        app.workspace.selectSession(id);
        shell.panels.openFile(`/repo/${id}/index.ts`, id);
      });
    }

    // 当前在 s8：
    // - 静态作用域 s8（当前）+ 最近 4 个非当前静态作用域（s7, s6, s5, s4）保持挂载；
    // - 最旧的纯静态作用域 s3 被 LRU 淘汰卸载；
    // - 含审阅编辑态的 s1 与含活跃浏览器的 s2 始终保活！
    const mountedFileOwners = new Set(
      [...el.querySelectorAll<HTMLElement>("[data-file-panel]")].map(
        (node) => node.dataset.resourceSession,
      ),
    );
    expect(mountedFileOwners.has("s8")).toBe(true);
    expect(mountedFileOwners.has("s7")).toBe(true);
    expect(mountedFileOwners.has("s6")).toBe(true);
    expect(mountedFileOwners.has("s5")).toBe(true);
    expect(mountedFileOwners.has("s4")).toBe(true);
    expect(mountedFileOwners.has("s3")).toBe(false);

    // 审阅编辑态 s1 保活
    expect(el.querySelector('[data-review-panel][data-resource-session="s1"]')).toBeTruthy();
    // 浏览器作用域 s2 保活
    const s2BrowserTab = shell.panels.store.getState().scopes.get("chat:s2")?.side[0];
    expect(s2BrowserTab?.kind).toBe("browser");
    expect(
      el.querySelector(`[data-panel-tab-id="${s2BrowserTab!.id}"]`),
    ).toBeTruthy();

    // 切回被淘汰的 s3 时，状态仍在 panels.store 中并可立即重新挂载渲染。
    await act(async () => {
      app.workspace.selectSession("s3");
    });
    expect(
      el.querySelector('[data-file-panel][data-resource-session="s3"]'),
    ).toBeTruthy();
  });
});
