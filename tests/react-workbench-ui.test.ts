// @vitest-environment jsdom
import { act, createElement as h, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SearchMenu } from "@/components/react/ui/SearchMenu";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { SourceText, DiffContent } from "@/components/react/panels/SourceText";
import { DocumentPreview } from "@/components/react/panels/DocumentPreview";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { createApplication } from "@/stores/react/application";
import { normalizeChangeViewOptions } from "@/lib/change-view-options";
import { deferred, hostSession } from "./helpers/react-application";
import { workbenchFixture } from "./helpers/react-workbench";
import type { DocumentPreview as Preview } from "@/services/document-preview.service";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
async function fixture() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (s: string) => s });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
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
  const f = workbenchFixture(),
    app = createApplication({ ...f.services, workbench: f.workbench });
  await app.ready;
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession("a"), hostSession("b")],
    sideChats: [],
  });
  app.workspace.selectSession("b");
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const render = (child: ReactNode) =>
    act(async () => {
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
              h(TooltipProvider, null, child),
            ),
          ),
        ),
      );
    });
  cleanup.push(async () => {
    await act(async () => root.unmount());
    app.dispose();
  });
  return { ...f, app, el, root, render };
}
const click = (node: Element) =>
  act(async () =>
    node.dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
const fill = (node: HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
it("源码选区保留原会话归属与选中文本；隐藏标签移除body浮层", async () => {
  const f = await fixture();
  await f.render(
    h(SourceText, {
      path: "/a.ts",
      text: "first\nsource quote\nlast",
      ownerId: "a",
      visible: true,
    }),
  );
  const code = f.el.querySelectorAll("[data-source-code]")[1];
  expect(code.classList.contains("text-selectable")).toBe(true);
  const range = document.createRange();
  range.selectNodeContents(code);
  Object.defineProperty(range, "getBoundingClientRect", {
    value: () => ({ left: 100, top: 100 }),
  });
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  await act(async () =>
    code.dispatchEvent(new Event("pointerup", { bubbles: true })),
  );
  const quote = [...document.querySelectorAll("button")].find(
    (n) =>
      n.textContent ===
      f.app.foundation.messages.t("sidePanel.file.quoteSelection"),
  )!;
  expect(quote).toBeTruthy();
  await click(quote);
  expect(
    f.app.workspace.drafts.get("a").draftReferences?.[0].content,
  ).toContain("source quote");
  expect(f.app.workspace.drafts.get("b").draftReferences).toBeUndefined();
  await f.render(
    h(SourceText, {
      path: "/a.ts",
      text: "first\nsource quote\nlast",
      ownerId: "a",
      visible: false,
    }),
  );
  expect(document.querySelector("[role=toolbar]")).toBeNull();
});
it("源码逐行渲染：长行换行、行号淡色，点击与定位标记光标行，行上没有评论入口", async () => {
  const f = await fixture();
  await f.render(
    h(SourceText, {
      path: "/a.ts",
      text: "first\nsecond\n\nfourth",
      ownerId: "a",
      visible: true,
      line: 2,
      revealSeq: 1,
    }),
  );
  const row = (line: number) =>
    f.el.querySelector<HTMLElement>(`[data-source-line="${line}"]`)!;
  const code = row(1).querySelector("[data-source-code]")!;
  expect(code.tagName).toBe("CODE");
  expect(code.className).toContain("whitespace-pre-wrap break-words");
  expect(row(3).querySelector("[data-source-code]")!.textContent).toBe("\u00a0");
  expect(row(1).firstElementChild!.className).toContain("w-12");
  expect(row(1).firstElementChild!.className).toContain("text-muted-foreground/40");
  expect(row(1).querySelector("button")).toBeNull();
  // 定位到第 2 行即为光标行
  expect(row(2).className).toContain("bg-accent/50");
  expect(row(2).firstElementChild!.className).toContain("text-foreground");
  await click(row(4));
  expect(row(4).className).toContain("bg-accent/50");
  expect(row(2).className).not.toContain("bg-accent/50");
});
it("选区评论插在末行下，输入法Enter不提交，普通Enter冻结源码到来源会话", async () => {
  const f = await fixture();
  await f.render(
    h(SourceText, {
      path: "/a.ts",
      text: "first\nsecond\nthird",
      ownerId: "a",
      visible: true,
    }),
  );
  // 评论只从选区浮标进入
  const code = f.el.querySelector('[data-source-line="2"] [data-source-code]')!,
    range = document.createRange();
  range.selectNodeContents(code);
  Object.defineProperty(range, "getBoundingClientRect", {
    value: () => ({ left: 100, top: 100 }),
  });
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  await act(async () =>
    code.dispatchEvent(new Event("pointerup", { bubbles: true })),
  );
  await click(
    [...document.querySelectorAll("button")].find(
      (n) =>
        n.textContent ===
        f.app.foundation.messages.t("sidePanel.file.commentSelection"),
    )!,
  );
  const input = f.el.querySelector("textarea")!;
  expect(input.closest("[data-source-line]")).toBeNull();
  expect(
    input.parentElement
      ?.closest("form")
      ?.parentElement?.previousElementSibling?.getAttribute("data-source-line"),
  ).toBe("2");
  await fill(input, "change this");
  await act(async () =>
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    ),
  );
  expect(f.app.workspace.drafts.get("a").draftReviewComments).toBeUndefined();
  await act(async () =>
    input.form!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    ),
  );
  expect(
    f.app.workspace.drafts.get("a").draftReviewComments?.[0],
  ).toMatchObject({
    origin: "file",
    side: "right",
    startLine: 2,
    endLine: 2,
    snapshot: "second",
    comment: "change this",
  });
  expect(f.app.workspace.drafts.get("b").draftReviewComments).toBeUndefined();
  expect(f.el.querySelector("[data-review-comment]")?.textContent).toContain(
    "change this",
  );
  // 展示态整行是进入编辑的按钮，内嵌的 role=button 是删除
  await click(f.el.querySelector("[data-review-comment] > button")!);
  const editing = f.el.querySelector(
    "[data-review-comment] textarea",
  )! as HTMLTextAreaElement;
  await fill(editing, "edited comment");
  await act(async () =>
    editing.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(
    f.app.workspace.drafts.get("a").draftReviewComments?.[0].comment,
  ).toBe("edited comment");
});
it("左侧Diff评论不投影到当前文件，折叠/切换和原始文本安全转义", async () => {
  const f = await fixture(),
    options = {
      ...normalizeChangeViewOptions(null),
      richPreview: false,
      wordWrap: false,
    };
  await f.render(
    h(DiffContent, {
      path: "/a.ts",
      before: "<script>old</script>",
      after: "new",
      diff: "@@ -1 +1 @@\n-<script>old</script>\n+new",
      ownerId: "a",
      scopeId: "git:/repo:unstaged:",
      visible: true,
      options,
    }),
  );
  expect(f.el.querySelector("script")).toBeNull();
  expect(f.el.textContent).toContain("<script>old</script>");
  // meta 行（无末尾换行）单独成行、不带行号与评论入口，只有增删两行是代码行
  expect(f.el.querySelectorAll("[data-review-row]")).toHaveLength(2);
  expect(
    [...f.el.querySelectorAll(".font-mono > div > div")].map((n) => n.textContent),
  ).toEqual([
    "1<script>old</script>",
    f.app.foundation.messages.t("changes.diff.noFinalNewline"),
    "1new",
    f.app.foundation.messages.t("changes.diff.noFinalNewline"),
  ]);
});
it("StrictMode与切文档取消旧打开；迟到文档和当前文档都恰好关闭一次", async () => {
  const f = await fixture(),
    a = deferred<Preview>(),
    b = deferred<Preview>(),
    closedA = vi.fn(),
    closedB = vi.fn();
  f.mocks.documents.open.mockImplementation((path: string) =>
    path === "/a.pdf" ? a.promise : b.promise,
  );
  await f.render(h(DocumentPreview, { path: "/a.pdf", visible: true }));
  await f.render(h(DocumentPreview, { path: "/b.pdf", visible: true }));
  await act(async () => {
    a.resolve({
      kind: "pdf",
      renderable: true,
      pages: [],
      render: vi.fn(),
      close: closedA,
    });
    b.resolve({
      kind: "pdf",
      renderable: true,
      pages: [],
      render: vi.fn(),
      close: closedB,
    });
  });
  expect(closedA).toHaveBeenCalled();
  await act(async () => f.app.workbench?.dispose());
  expect(closedB).toHaveBeenCalledOnce();
});

it("搜索菜单过滤候选并允许方向键从输入到菜单项，选择稳定value", async () => {
  const f = await fixture(),
    select = vi.fn();
  await f.render(
    h(SearchMenu, {
      label: "Choose",
      searchLabel: "Search",
      empty: "Empty",
      value: "main",
      options: [
        { value: "main", label: "main" },
        { value: "task", label: "task" },
      ],
      onSelect: select,
    }),
  );
  const trigger = f.el.querySelector("button")!;
  await act(async () =>
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  const input = document.querySelector(
    'input[aria-label="Search"]',
  )! as HTMLInputElement;
  expect(input).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, "task");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const items = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
  expect(items.map((item) => item.textContent)).toEqual(["task"]);
  await act(async () =>
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(document.activeElement).toBe(items[0]);
  await click(items[0]);
  expect(select).toHaveBeenCalledWith("task");
});
/** 着色是异步的：每轮在 act 里让出一会儿，着色结果随 act 结束提交到 DOM，再检查 */
const settle = (check: () => void) =>
  vi.waitFor(
    async () => {
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      check();
    },
    { timeout: 20_000 },
  );
/** 原文第 offset 个字符在 root 文本节点里的位置 */
function textPoint(root: Node, offset: number): [Node, number] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent!.length;
    if (offset <= length) return [node, offset];
    offset -= length;
  }
  throw new Error("offset out of range");
}
it("源码按整段高亮逐行着色：多行注释的后续行仍是注释", async () => {
  const f = await fixture();
  await f.render(
    h(SourceText, {
      path: "/a.ts",
      text: "/* a\nb */\nconst s = 1;",
      ownerId: "a",
      visible: true,
    }),
  );
  const code = (line: number) =>
    f.el.querySelector(`[data-source-line="${line}"] [data-source-code]`)!;
  await settle(() =>
    expect(code(2).querySelector(".hljs-comment")?.textContent).toBe("b */"),
  );
  expect(code(3).querySelector(".hljs-keyword")?.textContent).toBe("const");
  expect(code(3).textContent).toBe("const s = 1;");
});
it("超过 30 万字符不着色", async () => {
  const f = await fixture();
  await f.render(
    h(
      "div",
      null,
      h(SourceText, { path: "/small.ts", text: "const a = 1;", ownerId: "a", visible: true }),
      h(SourceText, {
        path: "/big.ts",
        text: "const b = 1;\n" + "x".repeat(300_000),
        ownerId: "a",
        visible: true,
      }),
    ),
  );
  const [small, big] = f.el.firstElementChild!.children;
  // 小文件着色落地时，大文件若参与着色也已开始；它始终保持纯文本
  await settle(() => expect(small.querySelector(".hljs-keyword")).not.toBeNull());
  expect(big.querySelector("[class*=hljs-]")).toBeNull();
  expect(big.querySelector('[data-source-line="1"] [data-source-code]')!.textContent).toBe(
    "const b = 1;",
  );
});
it("超过一万行时整块显示也着色，选区仍按原文偏移引用", async () => {
  const f = await fixture(),
    text = Array.from(
      { length: 10002 },
      (_, i) => `let line${i + 1} = ${i + 1};`,
    ).join("\n");
  await f.render(
    h(SourceText, { path: "/large.ts", text, ownerId: "a", visible: true }),
  );
  const pre = f.el.querySelector("[data-raw-source]")!;
  // 整块渲染没有行号；着色的 span 树放在 code 里，文本拼接仍等于原文
  await settle(() =>
    expect(pre.querySelector("code > .hljs-keyword")?.textContent).toBe("let"),
  );
  expect(f.el.querySelector("[data-source-line]")).toBeNull();
  expect(pre.textContent).toBe(text);
  // jsdom 的 Range 跨数万节点求文本极慢，只选前几行验证穿过 span 的偏移
  const range = document.createRange();
  range.setStart(...textPoint(pre, text.indexOf("line2 ")));
  range.setEnd(...textPoint(pre, text.indexOf("let line4 ")));
  Object.defineProperty(range, "getBoundingClientRect", {
    value: () => ({ left: 100, top: 100 }),
  });
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  await act(async () =>
    pre.dispatchEvent(new Event("pointerup", { bubbles: true })),
  );
  await click(
    [...document.querySelectorAll("button")].find(
      (n) =>
        n.textContent ===
        f.app.foundation.messages.t("sidePanel.file.quoteSelection"),
    )!,
  );
  expect(f.app.workspace.drafts.get("a").draftReferences?.[0]).toMatchObject({
    content: "line2 = 2;\nlet line3 = 3;\n",
    origin: { startLine: 2, endLine: 3 },
  });
});
it("超过一万行时整块预览按原文偏移引用，末尾换行不多算一行", async () => {
  const f = await fixture(),
    text = Array.from({ length: 10002 }, (_, i) => "line " + (i + 1)).join(
      "\n",
    );
  await f.render(
    h(SourceText, { path: "/large.txt", text, ownerId: "a", visible: true }),
  );
  const pre = f.el.querySelector("[data-raw-source]")!,
    range = document.createRange();
  // 整块渲染也自动换行，没有行号；纯文本语言着色后 code 里只有一个文本节点
  expect(pre.className).toContain("whitespace-pre-wrap break-words");
  expect(f.el.querySelector("[data-source-line]")).toBeNull();
  await settle(() => expect(pre.querySelector("code")).not.toBeNull());
  range.setStart(...textPoint(pre, text.indexOf("line 10001")));
  range.setEnd(...textPoint(pre, text.indexOf("line 10002")));
  Object.defineProperty(range, "getBoundingClientRect", {
    value: () => ({ left: 100, top: 100 }),
  });
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  await act(async () =>
    pre.dispatchEvent(new Event("pointerup", { bubbles: true })),
  );
  const quote = [...document.querySelectorAll("button")].find(
    (n) =>
      n.textContent ===
      f.app.foundation.messages.t("sidePanel.file.quoteSelection"),
  )!;
  await click(quote);
  expect(f.app.workspace.drafts.get("a").draftReferences?.[0]).toMatchObject({
    content: "line 10001\n",
    origin: { startLine: 10001, endLine: 10001 },
  });
});
