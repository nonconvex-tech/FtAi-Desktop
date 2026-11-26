import { test, expect } from "vitest";
import { normalizeCdpAxNodes } from "@shared/browser/agent/browser-ax-snapshot";

test("CDP 的 role/name 是 { type, value } 包装，要摊平成裸字符串", () => {
  const nodes = normalizeCdpAxNodes([
    {
      nodeId: "12",
      backendDOMNodeId: 8,
      role: { type: "role", value: "button" },
      name: { type: "computedString", value: "提交" },
    },
  ]);
  expect(nodes).toStrictEqual([
    { nodeId: "12", backendDOMNodeId: 8, role: "button", name: "提交", ignored: false },
  ]);
});

test("role 或 name 缺失时不抛错，缺 role 的节点后续会被裁掉", () => {
  const nodes = normalizeCdpAxNodes([
    { nodeId: "1", backendDOMNodeId: 4 },
    { nodeId: "2", backendDOMNodeId: 5, role: { value: "link" } },
  ]);
  expect(nodes[0]).toStrictEqual({
    nodeId: "1",
    backendDOMNodeId: 4,
    role: undefined,
    name: "",
    ignored: false,
  });
  expect(nodes[1]?.role).toBe("link");
});

test("非字符串的 role/name 当作缺失处理，不把对象透传下去", () => {
  const nodes = normalizeCdpAxNodes([
    { nodeId: "1", backendDOMNodeId: 4, role: { value: 42 }, name: { value: { nested: 1 } } },
  ]);
  expect(nodes[0]?.role).toBeUndefined();
  expect(nodes[0]?.name).toBe("");
});

test("ignored 归一成布尔值", () => {
  const nodes = normalizeCdpAxNodes([
    { nodeId: "1", backendDOMNodeId: 4, ignored: true },
    { nodeId: "2", backendDOMNodeId: 5, ignored: false },
    { nodeId: "3", backendDOMNodeId: 6 },
  ]);
  expect(nodes.map((node) => node.ignored)).toStrictEqual([true, false, false]);
});

test("backendDOMNodeId 不是数字时置空，避免把坏值带进 ref 表", () => {
  const nodes = normalizeCdpAxNodes([
    { nodeId: "1", backendDOMNodeId: "8", role: { value: "button" } },
    { nodeId: "2", backendDOMNodeId: 1.5, role: { value: "button" } },
  ]);
  expect(nodes[0]?.backendDOMNodeId).toBeUndefined();
  expect(nodes[1]?.backendDOMNodeId).toBeUndefined();
});

test("非数组输入返回空数组，不抛错", () => {
  expect(normalizeCdpAxNodes(undefined)).toStrictEqual([]);
  expect(normalizeCdpAxNodes({ nodes: [] })).toStrictEqual([]);
});

test("数组里混入非对象时跳过该项", () => {
  const nodes = normalizeCdpAxNodes([null, "x", { nodeId: "1", backendDOMNodeId: 4 }]);
  expect(nodes).toHaveLength(1);
  expect(nodes[0]?.nodeId).toBe("1");
});

test("缺少 nodeId 的节点跳过：没有标识就无法对应回 CDP 那棵树", () => {
  expect(normalizeCdpAxNodes([{ backendDOMNodeId: 4, role: { value: "button" } }])).toStrictEqual([]);
});

test("properties 数组里的状态摊平到节点上，未给的状态不出现在对象里", () => {
  const nodes = normalizeCdpAxNodes([
    {
      nodeId: "1",
      parentId: "0",
      backendDOMNodeId: 4,
      role: { type: "role", value: "checkbox" },
      name: { type: "computedString", value: "记住我" },
      value: { type: "string", value: "" },
      properties: [
        { name: "checked", value: { type: "tristate", value: "true" } },
        { name: "disabled", value: { type: "boolean", value: true } },
        { name: "focusable", value: { type: "boolean", value: true } },
        { name: "level", value: { type: "integer", value: 3 } },
        { name: "url", value: { type: "string", value: "https://example.com" } },
        { name: "expanded", value: { type: "booleanOrUndefined", value: false } },
      ],
    },
  ]);
  expect(nodes[0]).toStrictEqual({
    nodeId: "1",
    parentId: "0",
    backendDOMNodeId: 4,
    role: "checkbox",
    name: "记住我",
    ignored: false,
    value: "",
    checked: "true",
    disabled: true,
    level: 3,
    url: "https://example.com",
    expanded: false,
  });
  expect(nodes[0]).not.toHaveProperty("selected");
});

test("slider 的数值 value 转成字符串；类型不对的属性值丢弃", () => {
  const nodes = normalizeCdpAxNodes([
    {
      nodeId: "1",
      backendDOMNodeId: 4,
      role: { value: "slider" },
      value: { type: "number", value: 42 },
      properties: [
        { name: "checked", value: { type: "tristate", value: "maybe" } },
        { name: "level", value: { type: "integer", value: -1 } },
        { name: "disabled", value: { type: "boolean", value: "yes" } },
      ],
    },
  ]);
  expect(nodes[0]?.value).toBe("42");
  expect(nodes[0]).not.toHaveProperty("checked");
  expect(nodes[0]).not.toHaveProperty("level");
  expect(nodes[0]).not.toHaveProperty("disabled");
});
