// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { FileTreeSidebar } from "@/components/react/panels/Files";
import { renderFixture } from "./helpers/react-render";
import { workbenchFixture } from "./helpers/react-workbench";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

/** 只替换测量端口：测试直接改被观察元素的 clientWidth，再触发真实的 ResizeObserver 回调。 */
async function fixture() {
  const w = workbenchFixture(),
    f = await renderFixture({
      ...w,
      services: { ...w.services, workbench: w.workbench },
    });
  cleanups.push(f.dispose);
  let width = 600;
  const observers = new Set<{
    element: Element;
    callback: ResizeObserverCallback;
    observer: ResizeObserver;
  }>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: Element) {
        Object.defineProperty(element, "clientWidth", {
          configurable: true,
          get: () => width,
        });
        observers.add({ element, callback: this.callback, observer: this as unknown as ResizeObserver });
      }
      unobserve() {}
      disconnect() {
        for (const entry of observers)
          if (entry.observer === (this as unknown as ResizeObserver)) observers.delete(entry);
      }
    },
  );
  const resize = async (next: number) => {
    width = next;
    await act(async () => {
      for (const { callback, observer } of observers) callback([], observer);
    });
  };
  return { f, resize };
}

const renderTree = (f: Awaited<ReturnType<typeof fixture>>["f"], open = true) =>
  f.render(
    h(FileTreeSidebar, {
      cwd: "/repo",
      open,
      visible: true,
      onSelect() {},
    }),
  );

const treeShell = (f: Awaited<ReturnType<typeof fixture>>["f"]) => {
  const tree = f.el.querySelector('[role="tree"]');
  expect(tree).not.toBeNull();
  const aside = tree!.closest("aside");
  expect(aside).not.toBeNull();
  return aside!.parentElement as HTMLElement;
};

it("文件面板宽度不足时自动隐藏文件树，空间恢复后按偏好宽度重新展开", async () => {
  const { f, resize } = await fixture();
  await renderTree(f);
  expect(treeShell(f).style.width).toBe("240px");

  await resize(389);
  expect(treeShell(f).style.width).toBe("0px");

  // 390px 刚好能放下最小树宽与正文保留宽度，按最小树宽展示。
  await resize(390);
  expect(treeShell(f).style.width).toBe("150px");

  await resize(500);
  expect(treeShell(f).style.width).toBe("240px");
});

it("用户手动关闭文件树后，空间变宽也不会被自动展开", async () => {
  const { f, resize } = await fixture();
  await renderTree(f, false);
  expect(treeShell(f).style.width).toBe("0px");

  await resize(800);
  expect(treeShell(f).style.width).toBe("0px");
});
