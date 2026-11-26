import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_CURSOR_INJECTION_STYLE, hideAgentCursor, moveAgentCursor } from "../apps/browser-extension/src/overlay";

/**
 * 代理光标：封闭影子 DOM、不接收指针事件、被页面脚本删掉后自动重建、
 * 隐藏后彻底清除（包括观察器）。注入函数必须自包含（通过 toString 重建，和真实注入一样）。
 *
 * moveAgentCursor 的签名是 (x, y, style)：样式随注入一起传、是必需参数，没有兜底字面量；
 * 这里一律带上共用常量加浅色主色的样式。
 */
interface FakeNode { id: string; style: Record<string, string>; shadowMode?: string; shadowHtml: string; removed: boolean; attributes: Record<string, string>; inner: { style: Record<string, string>; attributes: Record<string, string> }[] }
const makeInner = () => ({ style: {} as Record<string, string>, attributes: {} as Record<string, string>, setAttribute(name: string, value: string) { this.attributes[name] = value; } });
class FakeObserver {
  static all: FakeObserver[] = [];
  disconnected = false;
  constructor(readonly callback: () => void) { FakeObserver.all.push(this); }
  observe() {}
  disconnect() { this.disconnected = true; }
  /** 模拟页面 DOM 发生变化；已断开的观察器不会再触发。 */
  fire() { if (!this.disconnected) this.callback(); }
}

const nodes = new Map<string, FakeNode>();
const created: FakeNode[] = [];
const fakeDocument = {
  getElementById: (id: string) => nodes.get(id) ?? null,
  createElement: () => {
    const node: FakeNode & { attachShadow: (init: { mode: string }) => { innerHTML: string }; setAttribute: (name: string, value: string) => void; remove: () => void } = {
      id: "", style: {}, shadowHtml: "", removed: false, attributes: {}, inner: [],
      // 影子根只实现常见写法需要的最小子集：写 innerHTML、按选择器取元素、追加子元素
      attachShadow(init) {
        node.shadowMode = init.mode;
        const root = {
          set innerHTML(value: string) { node.shadowHtml = value; },
          get innerHTML() { return node.shadowHtml; },
          querySelector: () => { const el = makeInner(); node.inner.push(el); return el; },
          appendChild: (child: unknown) => child, append: () => {},
        };
        return root;
      },
      setAttribute(name, value) { node.attributes[name] = value; },
      remove() { node.removed = true; nodes.delete(node.id); },
    };
    created.push(node);
    return node;
  },
  documentElement: { appendChild: (node: FakeNode) => { nodes.set(node.id, node); } },
};
const globals = globalThis as Record<string, unknown>;
let saved: Record<string, unknown>;
beforeEach(() => {
  nodes.clear(); created.length = 0; FakeObserver.all = [];
  saved = { document: globals.document, MutationObserver: globals.MutationObserver, window: globals.window };
  globals.document = fakeDocument; globals.MutationObserver = FakeObserver; globals.window = globals;
});
afterEach(() => { Object.assign(globals, saved); });

const rebuild = <T extends (...args: never[]) => void>(fn: T) => new Function(`return (${fn.toString()})`)() as T;
const cursorNodes = () => [...nodes.values()].filter(node => /cursor/i.test(node.id));

describe("代理光标覆盖层", () => {
  it("显示：只有一个光标节点，封闭影子 DOM，不接收指针事件，层级最高", () => {
    rebuild(moveAgentCursor)(100, 200, AGENT_CURSOR_INJECTION_STYLE);
    expect(cursorNodes()).toHaveLength(1);
    const host = cursorNodes()[0];
    expect(host.shadowMode).toBe("closed");
    expect(host.style.cssText ?? JSON.stringify(host.style)).toMatch(/pointer-events:\s*none/);
    expect(host.style.cssText ?? JSON.stringify(host.style)).toMatch(/2147483647/);
    expect(host.attributes["aria-hidden"]).toBe("true");
  });

  it("重复移动不叠加新节点，只更新位置", () => {
    const move = rebuild(moveAgentCursor);
    move(1, 2, AGENT_CURSOR_INJECTION_STYLE); move(30, 40, AGENT_CURSOR_INJECTION_STYLE); move(500, 600, AGENT_CURSOR_INJECTION_STYLE);
    expect(cursorNodes()).toHaveLength(1);
    const text = JSON.stringify(cursorNodes()[0]);
    expect(text).toMatch(/500/); expect(text).toMatch(/600/);
  });

  it("页面脚本把光标删掉：观察器触发后自动重建", () => {
    rebuild(moveAgentCursor)(10, 20, AGENT_CURSOR_INJECTION_STYLE);
    nodes.delete(cursorNodes()[0].id);
    expect(cursorNodes()).toHaveLength(0);
    FakeObserver.all.forEach(observer => observer.fire());
    expect(cursorNodes()).toHaveLength(1);
  });

  it("页面里别的变化不会让光标重复出现", () => {
    rebuild(moveAgentCursor)(10, 20, AGENT_CURSOR_INJECTION_STYLE);
    FakeObserver.all.forEach(observer => observer.fire());
    FakeObserver.all.forEach(observer => observer.fire());
    expect(cursorNodes()).toHaveLength(1);
  });

  it("隐藏：移除节点；之后页面变化也不会再重建", () => {
    rebuild(moveAgentCursor)(10, 20, AGENT_CURSOR_INJECTION_STYLE);
    rebuild(hideAgentCursor)();
    expect(cursorNodes()).toHaveLength(0);
    FakeObserver.all.forEach(observer => observer.fire());
    expect(cursorNodes()).toHaveLength(0);
  });

  it("没显示过就隐藏：不报错；隐藏后可以再次显示", () => {
    expect(() => rebuild(hideAgentCursor)()).not.toThrow();
    rebuild(moveAgentCursor)(1, 1, AGENT_CURSOR_INJECTION_STYLE);
    rebuild(hideAgentCursor)();
    rebuild(moveAgentCursor)(2, 2, AGENT_CURSOR_INJECTION_STYLE);
    expect(cursorNodes()).toHaveLength(1);
  });

  it("坐标不是有限数字（坏数据）：不画、不抛错", () => {
    const move = rebuild(moveAgentCursor);
    expect(() => { move(Number.NaN, 1, AGENT_CURSOR_INJECTION_STYLE); move(1, Number.POSITIVE_INFINITY, AGENT_CURSOR_INJECTION_STYLE); move("x" as never, 1, AGENT_CURSOR_INJECTION_STYLE); }).not.toThrow();
    expect(cursorNodes()).toHaveLength(0);
  });
});
