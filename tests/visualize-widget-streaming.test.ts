// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { inertStreamingFragment, repairStreamingHtml } from "../apps/rust-host/plugins/visualize/widget/runtime";

describe("Visualize 流式预览不执行代码", () => {
  it("去掉内联事件属性、内嵌页面与跳转标签，保留结构、样式与普通属性", () => {
    const fragment = inertStreamingFragment(
      document,
      repairStreamingHtml(
        '<style>.a{color:red}</style><div class="a" onclick="go()"><img src="x.png" onerror="sendPrompt(1)" alt="x">'
          + '<svg viewBox="0 0 10 10" onload="boom()"><rect width="5" height="5" onmouseover="x()"/></svg>'
          + '<iframe src="https://example.test"></iframe><object data="x"></object><meta http-equiv="refresh" content="0"><p>半截',
      ),
    );
    const host = document.createElement("div");
    host.append(fragment);

    expect(host.querySelector("style")?.textContent).toBe(".a{color:red}");
    expect(host.querySelector("div.a")).not.toBeNull();
    expect(host.querySelector("img")?.getAttribute("src")).toBe("x.png");
    expect(host.querySelector("svg rect")?.getAttribute("width")).toBe("5");
    expect(host.querySelector("p")?.textContent).toBe("半截");
    expect(host.querySelector("iframe, object, meta, script")).toBeNull();
    for (const element of Array.from(host.querySelectorAll("*"))) {
      expect(element.getAttributeNames().filter((name) => name.startsWith("on"))).toEqual([]);
    }
  });
});
