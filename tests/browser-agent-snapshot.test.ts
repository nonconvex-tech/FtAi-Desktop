import { test, expect } from "vitest";
import {
  buildSnapshot,
  type BrowserAxNode,
} from "@shared/browser/agent/browser-ax-snapshot";

function node(partial: Partial<BrowserAxNode> & { nodeId: string }): BrowserAxNode {
  return { backendDOMNodeId: 1, role: "generic", name: "", ...partial };
}

test("可交互节点按出现顺序分配 ref 并渲染成可寻址清单", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "heading", name: "登录", backendDOMNodeId: 4 }),
    node({ nodeId: "2", role: "textbox", name: "邮箱", backendDOMNodeId: 6 }),
    node({ nodeId: "3", role: "button", name: "提交", backendDOMNodeId: 8 }),
  ]);

  expect(result.table.tabId).toBe("browser:t1");
  expect(result.table.generation).toBe(1);
  expect([...result.table.entries.keys()]).toStrictEqual(["e1", "e2", "e3"]);
  expect(result.table.entries.get("e3")).toStrictEqual({
    ref: "e3",
    backendDOMNodeId: 8,
    role: "button",
    name: "提交",
  });
  expect(result.text).toBe(
    '@e1 [heading] "登录"\n@e2 [textbox] "邮箱"\n@e3 [button] "提交"',
  );
});

test("整页无可交互元素时算成功，返回空清单让模型自己改用截图", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "canvas", backendDOMNodeId: 4 }),
    node({ nodeId: "2", role: "generic", backendDOMNodeId: 5 }),
  ]);

  expect(result.table.entries.size).toBe(0);
  expect(result.text).toBe("");
});

test("定位不了的节点不进清单：没有 backendDOMNodeId 就无法取坐标", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "button", name: "无锚点", backendDOMNodeId: undefined }),
    node({ nodeId: "2", role: "button", name: "可点", backendDOMNodeId: 8 }),
  ]);

  expect([...result.table.entries.keys()]).toStrictEqual(["e1"]);
  expect(result.table.entries.get("e1")?.name).toBe("可点");
});

test("被标记 ignored 的节点对用户不可见，不该出现在给模型的清单里", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "button", name: "隐藏按钮", backendDOMNodeId: 4, ignored: true }),
    node({ nodeId: "2", role: "button", name: "可见按钮", backendDOMNodeId: 8 }),
  ]);

  expect([...result.table.entries.keys()]).toStrictEqual(["e1"]);
  expect(result.table.entries.get("e1")?.name).toBe("可见按钮");
});

test("ref 编号连续，被裁掉的节点不占号", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "button", name: "A", backendDOMNodeId: 4 }),
    node({ nodeId: "2", role: "generic", name: "丢弃", backendDOMNodeId: 5 }),
    node({ nodeId: "3", role: "button", name: "B", backendDOMNodeId: 6 }),
  ]);

  expect([...result.table.entries.keys()]).toStrictEqual(["e1", "e2"]);
  expect(result.table.entries.get("e2")?.name).toBe("B");
});

test("无障碍名为空的节点只渲染角色，不留空引号", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "button", name: "", backendDOMNodeId: 4 }),
  ]);

  expect(result.text).toBe("@e1 [button]");
});

test("状态后缀只输出非默认态：disabled / checked / expanded / value / url / level", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "heading", name: "设置", backendDOMNodeId: 2, level: 2 }),
    node({ nodeId: "2", role: "textbox", name: "邮箱", backendDOMNodeId: 3, value: "a@b.c", focused: true }),
    node({ nodeId: "3", role: "checkbox", name: "记住我", backendDOMNodeId: 4, checked: "true" }),
    node({ nodeId: "4", role: "checkbox", name: "订阅", backendDOMNodeId: 5, checked: "false" }),
    node({ nodeId: "5", role: "button", name: "提交", backendDOMNodeId: 6, disabled: true }),
    node({ nodeId: "6", role: "button", name: "更多", backendDOMNodeId: 7, expanded: false }),
    node({ nodeId: "7", role: "link", name: "帮助", backendDOMNodeId: 8, url: "https://example.com/help" }),
  ]);

  expect(result.text.split("\n")).toStrictEqual([
    '@e1 [heading] "设置" level=2',
    '@e2 [textbox] "邮箱" focused value="a@b.c"',
    '@e3 [checkbox] "记住我" checked',
    '@e4 [checkbox] "订阅"',
    '@e5 [button] "提交" disabled',
    '@e6 [button] "更多" collapsed',
    '@e7 [link] "帮助" url=https://example.com/help',
  ]);
});

test("缩进按保留下来的祖先数算，被裁掉的 generic 容器不占层级", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "RootWebArea", backendDOMNodeId: 1 }),
    node({ nodeId: "2", parentId: "1", role: "dialog", name: "确认删除", backendDOMNodeId: 2 }),
    node({ nodeId: "3", parentId: "2", role: "generic", backendDOMNodeId: 3 }),
    node({ nodeId: "4", parentId: "3", role: "generic", backendDOMNodeId: 4 }),
    node({ nodeId: "5", parentId: "4", role: "button", name: "取消", backendDOMNodeId: 5 }),
    node({ nodeId: "6", parentId: "4", role: "button", name: "删除", backendDOMNodeId: 6 }),
    node({ nodeId: "7", parentId: "1", role: "button", name: "页面按钮", backendDOMNodeId: 7 }),
  ]);

  expect(result.text.split("\n")).toStrictEqual([
    '@e1 [dialog] "确认删除"',
    '  @e2 [button] "取消"',
    '  @e3 [button] "删除"',
    '@e4 [button] "页面按钮"',
  ]);
});

test("parentId 成环的坏数据不会让快照死循环", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", parentId: "2", role: "button", name: "A", backendDOMNodeId: 1 }),
    node({ nodeId: "2", parentId: "1", role: "button", name: "B", backendDOMNodeId: 2 }),
  ]);
  expect(result.table.entries.size).toBe(2);
});

test("过长的名称与值被截断，一段长文案不该占满整份快照", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "textbox", name: "备注", backendDOMNodeId: 1, value: "x".repeat(500) }),
    node({ nodeId: "2", role: "button", name: "  多余   空白\n换行  ", backendDOMNodeId: 2 }),
  ]);
  const [first, second] = result.text.split("\n");
  expect(first?.length).toBeLessThan(140);
  expect(first?.endsWith('…"')).toBe(true);
  expect(second).toBe('@e2 [button] "多余 空白 换行"');
});

test("子 frame 的元素列在 [iframe] 标题下并续编号；没有可操作元素的 frame 整个省略", () => {
  const result = buildSnapshot(
    "browser:t1",
    1,
    [node({ nodeId: "1", role: "button", name: "主页面", backendDOMNodeId: 1 })],
    [
      { url: "https://ads.example.com/slot", nodes: [node({ nodeId: "1", role: "generic", backendDOMNodeId: 9 })] },
      {
        url: "https://pay.example.com/form",
        nodes: [
          node({ nodeId: "1", role: "textbox", name: "卡号", backendDOMNodeId: 11 }),
          node({ nodeId: "2", role: "button", name: "支付", backendDOMNodeId: 12 }),
        ],
      },
    ],
  );

  expect(result.text.split("\n")).toStrictEqual([
    '@e1 [button] "主页面"',
    '[iframe] "https://pay.example.com/form"',
    '  @e2 [textbox] "卡号"',
    '  @e3 [button] "支付"',
  ]);
  expect(result.table.entries.get("e3")?.backendDOMNodeId).toBe(12);
});

test("对话框与弹层角色进清单：模型要能看出按钮属于哪个弹层", () => {
  const result = buildSnapshot("browser:t1", 1, [
    node({ nodeId: "1", role: "alertdialog", name: "会话已过期", backendDOMNodeId: 1 }),
    node({ nodeId: "2", role: "alert", name: "保存失败", backendDOMNodeId: 2 }),
    node({ nodeId: "3", role: "option", name: "北京", backendDOMNodeId: 3, selected: true }),
  ]);
  expect(result.text.split("\n")).toStrictEqual([
    '@e1 [alertdialog] "会话已过期"',
    '@e2 [alert] "保存失败"',
    '@e3 [option] "北京" selected',
  ]);
});
