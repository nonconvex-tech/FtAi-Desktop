import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildStandaloneExportHtml,
  isSvgWidgetCode,
  labelsForLocale,
  repairStreamingHtml,
  repairStreamingSvg,
  sanitizeFileSlug,
} from "../apps/rust-host/plugins/visualize/widget/runtime";
import {
  buildVisualizeWidgetHtml,
  visualizeWidgetHtmlPath,
} from "../scripts/build/build-visualize-widget.mjs";

describe("Visualize 沙箱容器运行时与流式修复引擎", () => {
  it("准确识别裸 SVG 与 HTML 片段", () => {
    expect(isSvgWidgetCode("  \n<svg viewBox='0 0 100 100'></svg>")).toBe(true);
    expect(isSvgWidgetCode("<div><svg></svg></div>")).toBe(false);
  });

  it("SVG 流式阶段在根标签闭合前保持空串，闭合后补齐嵌套标签并剥离脚本与半截样式", () => {
    expect(repairStreamingSvg('<svg viewBox="0 0 600')).toBe("");

    const partialWithHalfStyle =
      '<svg viewBox="0 0 600 300"><style>.box { fill: var(--node-blue-fill);';
    expect(repairStreamingSvg(partialWithHalfStyle)).toBe('<svg viewBox="0 0 600 300"></svg>');

    const partialNested =
      '<svg viewBox="0 0 600 300"><style>.a > .b { stroke-width: 2; }</style><g id="layer"><rect x="10" y="10" width="80" height="40"/><text x="20" y="30">Node<tspan dx="4';
    expect(repairStreamingSvg(partialNested)).toBe(
      '<svg viewBox="0 0 600 300"><style>.a > .b { stroke-width: 2; }</style><g id="layer"><rect x="10" y="10" width="80" height="40"/><text x="20" y="30">Node</text></g></svg>',
    );

    const withScript =
      '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/><script>window.evil = 1';
    expect(repairStreamingSvg(withScript)).toBe(
      '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>',
    );
  });

  it("HTML 流式阶段跳过空元素闭合、剥离脚本并补全未闭合容器", () => {
    const raw =
      '<div class="card"><input type="range" min="0" max="100"><hr><section><h4>标题</h4><p>半截内容<script>echarts.init(';
    expect(repairStreamingHtml(raw)).toBe(
      '<div class="card"><input type="range" min="0" max="100"><hr><section><h4>标题</h4><p>半截内容</p></section></div>',
    );
  });

  it("文件名归一化与独立 HTML 导出会将同源 /vendor/* 重写为外部浏览器可用的 CDN 地址", () => {
    expect(sanitizeFileSlug("system/arch: overview?")).toBe("system_arch_overview");
    expect(sanitizeFileSlug("...")).toBe("visualization");

    const exported = buildStandaloneExportHtml(
      "Q3 <Revenue>",
      '<script src="/vendor/echarts.min.js"></script><div id="chart"></div>',
      "dark",
      ":root{--bg-export:#181818;}",
    );
    expect(exported).toContain('data-theme="dark"');
    expect(exported).toContain("<title>Q3 &lt;Revenue&gt;</title>");
    expect(exported).toContain("https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js");
    expect(exported).not.toContain('"/vendor/echarts.min.js"');
  });

  it("根据宿主语言切换中英文工具栏文案", () => {
    expect(labelsForLocale("zh-CN").copyImage).toBe("复制图片");
    expect(labelsForLocale("en-US").copyImage).toBe("Copy image");
  });

  it("内联操作栏固定悬浮于视口右上角且画布使用 flow-root，避免撑高文档触发误滚", async () => {
    const html = await buildVisualizeWidgetHtml();
    expect(html).toMatch(/#vis-toolbar\s*\{[^}]*position:\s*fixed;[^}]*top:\s*8px;[^}]*right:\s*8px;/s);
    expect(html).not.toContain("margin: 6px 2px 2px auto");
    expect(html).toMatch(/#vis-shell\s*\{[^}]*display:\s*flow-root;/s);
    expect(html).toMatch(/#vis-stage\s*\{[^}]*display:\s*flow-root;/s);
    expect(html).toMatch(/\.vis-tool-btn::after\s*\{[^}]*top:\s*calc\(100%\s*\+\s*6px\);/s);
    expect(html).toContain("scrollbar-width: thin");
  });

  it("嵌入 Rust 插件的 widget.html 与源码构建产物严格一致", async () => {
    const expected = await buildVisualizeWidgetHtml();
    const actual = readFileSync(visualizeWidgetHtmlPath, "utf8");
    expect(actual).toBe(expected);
  });
});
