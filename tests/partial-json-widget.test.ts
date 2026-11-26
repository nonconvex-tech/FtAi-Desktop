import { describe, expect, it } from "vitest";
import { parsePartialWidgetArgs } from "@/lib/partial-json-widget";

describe("parsePartialWidgetArgs", () => {
  it("逐步流式增长时稳定提取 title、loading_messages 与半截 widget_code", () => {
    expect(parsePartialWidgetArgs("")).toEqual({});
    expect(parsePartialWidgetArgs("{")).toEqual({});
    expect(parsePartialWidgetArgs('{"title":"arch_')).toEqual({ title: "arch_" });
    expect(parsePartialWidgetArgs('{"title":"arch_map","loading_messages":["正在布局节点')).toEqual({
      title: "arch_map",
      loading_messages: ["正在布局节点"],
    });
    expect(
      parsePartialWidgetArgs(
        '{"title":"arch_map","loading_messages":["正在布局节点","正在连线"],"widget_code":"<svg viewBox=\\"0 0 680 300\\">\\n<rect width=\\"120\\"',
      ),
    ).toEqual({
      title: "arch_map",
      loading_messages: ["正在布局节点", "正在连线"],
      widget_code: '<svg viewBox="0 0 680 300">\n<rect width="120"',
    });
  });

  it("丢弃末尾尚未流完的转义序列与高位代理项，完整到达后再解码", () => {
    expect(parsePartialWidgetArgs('{"widget_code":"line1\\')).toEqual({
      widget_code: "line1",
    });
    expect(parsePartialWidgetArgs('{"widget_code":"hex:\\u00')).toEqual({
      widget_code: "hex:",
    });
    expect(parsePartialWidgetArgs('{"widget_code":"emoji:\\uD83D')).toEqual({
      widget_code: "emoji:",
    });
    expect(parsePartialWidgetArgs('{"widget_code":"emoji:\\uD83D\\uDE')).toEqual({
      widget_code: "emoji:",
    });
    expect(parsePartialWidgetArgs('{"widget_code":"emoji:\\uD83D\\uDE80!"}')).toEqual({
      widget_code: "emoji:🚀!",
    });
  });

  it("widget_code 内部包含的嵌套 JSON 字段不会覆盖顶层 title", () => {
    const realistic =
      '{"widget_code":"<script>chart.setOption({\\"title\\":\\"Inner Chart\\"});</script>","title":"outer_';
    expect(parsePartialWidgetArgs(realistic)).toEqual({
      widget_code: '<script>chart.setOption({"title":"Inner Chart"});</script>',
      title: "outer_",
    });
  });
});
