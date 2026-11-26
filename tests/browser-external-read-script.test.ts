import { afterEach, expect, it, vi } from "vitest";
import { readBrowserDocument } from "@shared/browser/agent/browser-read-script";

// 无 DOM 的单测只锁序列化、值遮盖与清理；真实 innerText 的逐字对照另在 Electron 留证。
function fixture(type = "search", value = "搜索词") {
  const inserted: { text: string; remove: () => void }[] = [];
  const element = { type, value, parentElement: null, checkVisibility: () => true, after: (node: any) => inserted.push(node) };
  const body = { querySelectorAll: () => [element], get innerText() { return ['正文', ...inserted.map(node => node.text)].join('\n'); } };
  const document = { body, title: "标题", contentType: "text/html", createTextNode: (text: string) => ({ text, remove: () => inserted.pop() }) };
  const style = { display: "block", visibility: "visible", opacity: "1", getPropertyValue: () => "none" };
  vi.stubGlobal("document", document); vi.stubGlobal("location", { href: "https://example.com/read" });
  vi.stubGlobal("getComputedStyle", () => style);
  const read = new Function(`return (${readBrowserDocument.toString()})`)() as typeof readBrowserDocument;
  return { read, inserted, element, document, style };
}
afterEach(() => vi.unstubAllGlobals());
it("自包含函数在没有模块作用域时返回同一文档的地址、标题、类型和正文", () => {
  const f = fixture();
  expect(f.read()).toEqual({ url: "https://example.com/read", title: "标题", contentType: "text/html", text: "正文\n搜索词" });
  expect(f.inserted).toHaveLength(0);
});
it.each([["password", "none"], ["text", "disc"], ["date", "circle"]])("遮盖控件 %s/%s 不泄露值", (type, security) => {
  const f = fixture(type, "秘密"); f.style.getPropertyValue = () => security;
  expect(f.read().text).toBe("正文\n<browser__redacted_form_control />"); expect(f.inserted).toHaveLength(0);
});
it("读取抛错也清理临时节点", () => {
  const f = fixture(); Object.defineProperty(f.document.body, "innerText", { get: () => { throw new Error("读取失败"); } });
  expect(() => f.read()).toThrow("读取失败"); expect(f.inserted).toHaveLength(0);
});
it("没有body仍返回地址和类型，正文为空", () => {
  const f = fixture(); f.document.body = null as any;
  expect(f.read()).toMatchObject({ text: "", contentType: "text/html", url: "https://example.com/read" });
});
