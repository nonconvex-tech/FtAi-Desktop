// @vitest-environment jsdom
import { act, createElement as h, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SearchMenu } from "@/components/react/ui/SearchMenu";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { DocumentPreview } from "@/components/react/panels/DocumentPreview";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { createApplication } from "@/stores/react/application";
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
it("StrictMode与切文档取消旧打开；迟到文档和当前文档都恰好关闭一次", async () => {
  const f = await fixture(),
    a = deferred<Preview>(),
    b = deferred<Preview>(),
    closedA = vi.fn(),
    closedB = vi.fn();
  f.mocks.documents.open.mockImplementation((path: string) =>
    path === "/a.pdf" ? a.promise : b.promise,
  );
  await f.render(h(DocumentPreview, { path: "/a.pdf", visible: true, reading: { path: "/a.pdf", source: false } }));
  await f.render(h(DocumentPreview, { path: "/b.pdf", visible: true, reading: { path: "/b.pdf", source: false } }));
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
