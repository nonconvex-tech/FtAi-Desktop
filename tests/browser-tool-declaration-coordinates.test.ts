import { describe, expect, it } from "vitest";
import { browserDynamicTools, browserToolResult, browserToolPrompts } from "./helpers/browser-tool-harness";
import { i18n } from "./helpers/service-messages";
import zhCN from "@/i18n/messages/zh-CN";
import enUS from "@/i18n/messages/en-US";
import type { AppLocale } from "./helpers/service-messages";

/**
 * 工具声明与提示词（扩展开关开 / 关两档 × 中英文，共四份），以及与提示词相关的中英文。
 *
 * - 新参数与必填项：点击 / 悬停的 ref 改可选、加 x、y；滚动 deltaY 改可选、加 deltaX 与落点 x、y；逐字输入 ref 改可选；
 *   截图加 fullPage、region（互斥由处理器校验）；新工具 browser_drag（fromX、fromY、toX、toY 必填）；
 * - 工具数开关开 19、关 18（含 browser_drag）；
 * - 截图说明不写「不要按坐标推理」「已按 CSS 像素缩放」；
 * - debugger_cancelled 的新提示；两个新错误码有提示且不要求停下来；没有 user_busy；
 * - 截图说明文字改为不分浏览器的「浏览器页面截图」/ Browser page screenshot。
 *
 * 提示词只锚定规则的意思（关键词），不锁具体措辞；英文里不许混进中文。
 */

type Tool = { type: "function"; name: string; description: string; inputSchema: { type: string; properties: Record<string, any>; required: string[]; additionalProperties: boolean } };
type Spec = { type: "namespace"; name: string; description: string; tools: Tool[] };

// 给模型的说明只有英文一份（在 Rust 宿主的 browser 插件里）
const LOCALES: AppLocale[] = ["en-US"];
const SWITCHES = [true, false];
const CJK = /[一-鿿]/;

const BASE_TOOLS = [
  "browser_open", "browser_navigate", "browser_reload", "browser_snapshot", "browser_read", "browser_screenshot",
  "browser_click", "browser_hover", "browser_fill", "browser_type", "browser_select", "browser_upload", "browser_press",
  "browser_scroll", "browser_wait", "browser_tabs", "browser_close", "browser_drag", "browser_show", "browser_keep",
];
const toolsFor = (chromeEnabled: boolean) => (chromeEnabled ? [...BASE_TOOLS, "browser_dialog"] : BASE_TOOLS);

function spec(locale: AppLocale, chromeEnabled: boolean): Spec {
  return (browserDynamicTools as unknown as (l: AppLocale, o: { chromeEnabled: boolean }) => Spec)(locale, { chromeEnabled });
}
const toolOf = (value: Spec, name: string) => {
  const found = value.tools.find((item) => item.name === name);
  expect(found, `没有声明 ${name}`).toBeDefined();
  return found!;
};
const describeText = (value: Tool) => [value.description, ...Object.values(value.inputSchema.properties).map((property) => String(property.description ?? ""))].join("\n");

describe("工具声明：四份（开关开 / 关 × 中英文）", () => {
  for (const chromeEnabled of SWITCHES) {
    for (const locale of LOCALES) {
      const label = `开关${chromeEnabled ? "开" : "关"} · ${locale}`;

      it(`${label}：工具数 ${toolsFor(chromeEnabled).length}，含 browser_drag；命名空间含延迟工具索引（已放宽 1024 上限）`, () => {
        // 0.14 Rust 宿主不再限制命名空间为 1024 字符，通用操作指南与延迟加载工具索引由 browser_tabs 移入 tool:browser
        const value = spec(locale, chromeEnabled);
        expect(value.tools.map((item) => item.name).sort()).toEqual([...toolsFor(chromeEnabled)].sort());
        expect(value.description).toContain("tool_search");
      });

      it(`${label}：browser_drag 只作用于标签，fromX、fromY、toX、toY 四个都必填、都是数字，带 display_title`, () => {
        const schema = toolOf(spec(locale, chromeEnabled), "browser_drag").inputSchema;
        expect(schema.required.sort()).toEqual(["display_title", "fromX", "fromY", "tabId", "toX", "toY"].sort());
        for (const field of ["fromX", "fromY", "toX", "toY"]) {
          expect(schema.properties[field], field).toMatchObject({ type: "number" });
          expect(String(schema.properties[field].description ?? "").length, `${field} 要有说明`).toBeGreaterThan(0);
        }
      });

      it(`${label}：browser_click 的 ref 改可选，新增数字 x、y；button、clickCount 不变`, () => {
        const schema = toolOf(spec(locale, chromeEnabled), "browser_click").inputSchema;
        expect(schema.required).not.toContain("ref");
        expect(schema.required).toEqual(expect.arrayContaining(["tabId", "display_title"]));
        expect(schema.properties.x).toMatchObject({ type: "number" });
        expect(schema.properties.y).toMatchObject({ type: "number" });
        expect(schema.properties.ref).toMatchObject({ type: "string" });
        expect(schema.properties.button).toMatchObject({ enum: ["left", "right"] });
        expect(schema.properties.clickCount).toMatchObject({ enum: [1, 2] });
      });

      it(`${label}：browser_hover 的 ref 改可选，新增 x、y`, () => {
        const schema = toolOf(spec(locale, chromeEnabled), "browser_hover").inputSchema;
        expect(schema.required).not.toContain("ref");
        expect(schema.properties.x).toMatchObject({ type: "number" });
        expect(schema.properties.y).toMatchObject({ type: "number" });
      });

      it(`${label}：browser_scroll 的 deltaY 改可选，新增 deltaX 与落点 x、y`, () => {
        const schema = toolOf(spec(locale, chromeEnabled), "browser_scroll").inputSchema;
        expect(schema.required).not.toContain("deltaY");
        for (const field of ["deltaX", "deltaY", "x", "y"]) expect(schema.properties[field], field).toMatchObject({ type: "number" });
      });

      it(`${label}：browser_type 的 ref 改可选（不给就输入到当前焦点），text 仍必填`, () => {
        const schema = toolOf(spec(locale, chromeEnabled), "browser_type").inputSchema;
        expect(schema.required).not.toContain("ref");
        expect(schema.required).toContain("text");
      });

      it(`${label}：填写、下拉、上传仍只认编号（ref 必填，没有坐标）`, () => {
        for (const name of ["browser_fill", "browser_select", "browser_upload"]) {
          const schema = toolOf(spec(locale, chromeEnabled), name).inputSchema;
          expect(schema.required, name).toContain("ref");
          expect(schema.properties, name).not.toHaveProperty("x");
        }
      });

      it(`${label}：browser_screenshot 新增可选 fullPage（布尔）与 region（x、y、width、height 数字）`, () => {
        const schema = toolOf(spec(locale, chromeEnabled), "browser_screenshot").inputSchema;
        expect(schema.required).not.toContain("fullPage");
        expect(schema.required).not.toContain("region");
        expect(schema.properties.fullPage).toMatchObject({ type: "boolean" });
        expect(schema.properties.region).toMatchObject({ type: "object" });
        const region = schema.properties.region;
        for (const field of ["x", "y", "width", "height"]) expect(region.properties?.[field], `region.${field}`).toMatchObject({ type: "number" });
        expect([...(region.required ?? [])].sort()).toEqual(["height", "width", "x", "y"]);
      });

      it(`${label}：新参数都有说明；英文说明里没有中文`, () => {
        const value = spec(locale, chromeEnabled);
        const fields: [string, string][] = [
          ["browser_click", "x"], ["browser_click", "y"], ["browser_hover", "x"], ["browser_scroll", "deltaX"], ["browser_scroll", "x"],
          ["browser_screenshot", "fullPage"], ["browser_screenshot", "region"],
        ];
        for (const [name, field] of fields) {
          const text = String(toolOf(value, name).inputSchema.properties[field]?.description ?? "");
          expect(text.length, `${name}.${field} 缺说明`).toBeGreaterThan(0);
          if (locale === "en-US") expect(text, `${name}.${field}`).not.toMatch(CJK);
        }
        if (locale === "en-US") expect(describeText(toolOf(value, "browser_drag"))).not.toMatch(CJK);
      });
    }
  }
});

describe("提示词", () => {

  it("英文截图说明：不再写 never reason by coordinates / scaled to CSS pixels", () => {
    const text = describeText(toolOf(spec("en-US", true), "browser_screenshot"));
    expect(text).not.toMatch(/reason by coordinates/i);
    expect(text).not.toMatch(/scaled to CSS pixels/i);
  });

  it.each(LOCALES)("%s：截图说明讲到整页被截断时怎么办（truncated）", (locale) => {
    const text = describeText(toolOf(spec(locale, true), "browser_screenshot"));
    expect(text).toMatch(/truncated/);
  });

  it.each(LOCALES)("%s：点击说明讲到可以按截图上的坐标点（坐标与截图同时出现）", (locale) => {
    const text = describeText(toolOf(spec(locale, true), "browser_click"));
    if (locale === "zh-CN") { expect(text).toMatch(/坐标/); expect(text).toMatch(/截图/); }
    else { expect(text).toMatch(/coordinate/i); expect(text).toMatch(/screenshot/i); }
  });

  it.each(LOCALES)("%s：错误提示里有两个新码，没有 user_busy", (locale) => {
    const hints = browserToolPrompts(locale).errorHints;
    expect(hints).not.toHaveProperty("user_busy");
    for (const code of ["screenshot_required", "coordinate_out_of_range"]) {
      expect(typeof hints[code], `${locale} 缺 ${code} 提示`).toBe("string");
      expect(hints[code].trim().length).toBeGreaterThan(0);
      if (locale === "en-US") expect(hints[code]).not.toMatch(CJK);
      else expect(hints[code]).toMatch(CJK);
    }
  });

  it("英文 debugger_cancelled 提示：同上，并且没有中文", () => {
    const hint = browserToolPrompts("en-US").errorHints.debugger_cancelled;
    expect(hint).toMatch(/cancel/i);
    expect(hint).toMatch(/new message/i);
    expect(hint).toMatch(/built-in browser/i);
    expect(hint).not.toMatch(CJK);
  });
});

describe("结果层：两个新码不要求停下来，Chrome 已取消仍要停下来", () => {
  const failure = (source: "builtin" | "chrome", code: string, locale: AppLocale) => {
    const response = browserToolResult({ kind: "error", source, code }, { locale, nonce: () => "0".repeat(32) });
    return JSON.parse(String((response.contentItems[0] as { text: string }).text)) as Record<string, unknown>;
  };

  for (const locale of LOCALES) {
    it.each([["builtin"], ["chrome"]] as const)(`${locale} · %s 来源：screenshot_required、coordinate_out_of_range 有提示、没有 nextStep`, (source) => {
      for (const code of ["screenshot_required", "coordinate_out_of_range"]) {
        const payload = failure(source, code, locale);
        expect(payload.code).toBe(`browser_${code}`);
        expect(typeof payload.hint).toBe("string");
        expect(payload).not.toHaveProperty("nextStep");
      }
    });

    it(`${locale} · Chrome 来源的 debugger_cancelled：带新提示与「停下来问用户」`, () => {
      const payload = failure("chrome", "debugger_cancelled", locale);
      expect(payload.code).toBe("browser_debugger_cancelled");
      expect(payload.hint).toBe(browserToolPrompts(locale).errorHints.debugger_cancelled);
      expect(payload.nextStep).toBe(browserToolPrompts(locale).stopOnFailure);
    });

    it(`${locale} · 内置来源的 user_busy 不再有专门的码（按命令失败兜底）`, () => {
      expect(failure("builtin", "user_busy", locale).code).not.toBe("browser_user_busy");
    });
  }
});

describe("截图说明文字不分浏览器（中英文）", () => {

  it("英文：Browser page screenshot", () => {
    expect((enUS as any).chat.browserScreenshot.alt).toBe("Browser page screenshot");
    i18n.global.locale.value = "en-US";
    try {
      expect(i18n.global.t("chat.browserScreenshot.alt")).toBe("Browser page screenshot");
    } finally { i18n.global.locale.value = "zh-CN"; }
  });

  it("截图卡片的其他文字也不提「内置」", () => {
    expect(JSON.stringify((zhCN as any).chat.browserScreenshot)).not.toMatch(/内置/);
    expect(JSON.stringify((enUS as any).chat.browserScreenshot)).not.toMatch(/built-in/i);
  });
});
