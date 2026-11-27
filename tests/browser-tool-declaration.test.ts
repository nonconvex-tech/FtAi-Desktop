import { describe, expect, it } from "vitest";
import { browserDynamicTools } from "./helpers/browser-tool-harness";
import { BROWSER_AGENT_TOOL_NAMESPACE } from "@shared/browser/agent/browser-agent-contract";
import { BROWSER_AGENT_KEYS } from "@shared/browser/agent/browser-agent-ipc-params";
import {
  browserOfToolCall, collapseBrowserToolBlocks, isBrowserScreenshotItem, isBrowserToolBlock,
} from "@/lib/chat-browser-activity";
import type { AppLocale } from "@/i18n";
import type { ChatBlock, ChatItem } from "@/types";

/**
 * 工具声明与提示词（扩展开关开 / 关两档 × 中英文），
 * 以及工具名契约：工具声明里的名字与界面识别（chat-browser-activity.ts）用的名字对齐。
 *
 * 提示词只锚定规则的意思（几个关键词同在一句话里），不锁具体措辞。
 */

type Spec = { type: "namespace"; name: string; description: string; tools: Tool[] };
type Tool = { type: "function"; name: string; description: string; inputSchema: { properties: Record<string, any>; required: string[]; additionalProperties: boolean } };

// 给模型的说明只有英文一份（在 Rust 宿主的 browser 插件里）
const LOCALES: AppLocale[] = ["en-US"];
const SWITCHES = [true, false];

/**
 * 开关开时的工具：内置的全部 + browser_dialog（由 chrome_dialog 改名）与 browser_drag，另有显示 / 收起与留下标记，开关开 21 个、关 20 个。
 */
const ALL_TOOLS = [
  "browser_open", "browser_navigate", "browser_reload", "browser_snapshot", "browser_read", "browser_screenshot",
  "browser_click", "browser_hover", "browser_fill", "browser_type", "browser_select", "browser_upload", "browser_press",
  "browser_scroll", "browser_wait", "browser_tabs", "browser_close", "browser_dialog", "browser_drag", "browser_show", "browser_keep",
];
/**
 * 开关关时少一个 browser_dialog——它只支持 Chrome，开关关时后端不支持，对模型直接藏起来（照 codex）。
 */
const toolsFor = (chromeEnabled: boolean) => (chromeEnabled ? ALL_TOOLS : ALL_TOOLS.filter((name) => name !== "browser_dialog"));

function spec(locale: AppLocale, chromeEnabled: boolean): Spec {
  const value = (browserDynamicTools as unknown as (l: AppLocale, o: { chromeEnabled: boolean }) => Spec)(locale, { chromeEnabled });
  expect(value.type).toBe("namespace");
  return value;
}
const tool = (value: Spec, name: string) => value.tools.find((item) => item.name === name)!;
/** 命名空间说明 + 每个工具的说明 + 每个参数的说明：模型能看到的全部文字。 */
function visibleTexts(value: Spec): string[] {
  return [
    value.description,
    ...value.tools.flatMap((item) => [item.description, ...Object.values(item.inputSchema.properties).map((property) => String(property.description ?? ""))]),
  ];
}
/** 按句切开：中文按「。；」，英文按句号。 */
function sentences(value: Spec, locale: AppLocale): string[] {
  return visibleTexts(value).flatMap((text) => text.split(locale === "zh-CN" ? /[。；]/ : /(?<=\.)\s+/));
}
const someSentence = (value: Spec, locale: AppLocale, ...patterns: RegExp[]) =>
  sentences(value, locale).some((sentence) => patterns.every((pattern) => pattern.test(sentence)));

describe("只有一个浏览器命名空间，开关开 21 个工具、开关关 20 个（含 browser_drag、browser_show、browser_keep）", () => {
  for (const chromeEnabled of SWITCHES) {
    for (const locale of LOCALES) {
      const label = `开关${chromeEnabled ? "开" : "关"} · ${locale}`;

      it(`${label}：命名空间 ftai_browser，含工具用法与延迟索引（已放宽 0.12 的 1024 字符上限）`, () => {
        // 0.14 起 Rust 宿主不限制命名空间说明为 1024 字符，通用引导与延迟工具索引移入 tool:browser
        const value = spec(locale, chromeEnabled);
        expect(value.name).toBe(BROWSER_AGENT_TOOL_NAMESPACE);
        expect(value.name).toBe("ftai_browser");
        expect(value.description).toContain("tool_search");
      });

      it(`${label}：恰好 ${toolsFor(chromeEnabled).length} 个工具${chromeEnabled ? "" : "（不声明 browser_dialog）"}，没有 chrome_* 工具`, () => {
        const names = spec(locale, chromeEnabled).tools.map((item) => item.name);
        expect([...names].sort()).toEqual([...toolsFor(chromeEnabled)].sort());
        expect(names.filter((name) => name.startsWith("chrome_"))).toEqual([]);
      });

      it(`${label}：每个工具有说明、display_title 必填`, () => {
        for (const item of spec(locale, chromeEnabled).tools) {
          expect(item.description.length, item.name).toBeGreaterThan(10);
          expect(item.inputSchema.required, item.name).toContain("display_title");
        }
      });

      it(`${label}：browser_press 的按键表沿用内置（回归）`, () => {
        expect(tool(spec(locale, chromeEnabled), "browser_press").inputSchema.properties.key.enum).toEqual([...BROWSER_AGENT_KEYS]);
      });
    }
  }
});

// browser_dialog 只在开关开时声明，下面两条只跑开关开
describe("browser_dialog 的声明（只在开关开时有）", () => {
  for (const locale of LOCALES) {
    const label = `开关开 · ${locale}`;

    it(`${label}：browser_dialog 参数（tabId、action accept/dismiss、可选 text），没有 consequence`, () => {
      const schema = tool(spec(locale, true), "browser_dialog").inputSchema;
      expect(schema.required).toEqual(expect.arrayContaining(["tabId", "action", "display_title"]));
      expect(schema.required).not.toContain("text");
      expect(schema.required).not.toContain("consequence");
      expect(schema.properties.action).toMatchObject({ type: "string", enum: ["accept", "dismiss"] });
      expect(schema.properties.text).toMatchObject({ type: "string" });
      expect(Object.keys(schema.properties).sort()).toEqual(["action", "display_title", "tabId", "text"]);
    });

    // 内置弹窗由用户自己点，browser_dialog 只支持 Chrome；只锁关键词，措辞由实现定。
    // 「Chrome」「用户」两个词原有说明里本来就有（「离开此网站？」那句），所以再要求「内置」与「用户」同在一句里
    it(`${label}：browser_dialog 的说明写明只支持 Chrome、内置浏览器的弹窗由用户自己点`, () => {
      const description = tool(spec(locale, true), "browser_dialog").description;
      expect(description).toContain("Chrome");
      const builtinByUser = description.split(locale === "zh-CN" ? /[。；]/ : /(?<=\.)\s+/)
        .some((sentence) => (locale === "zh-CN" ? /内置/.test(sentence) && /用户/.test(sentence) : /built-in/i.test(sentence) && /\buser/i.test(sentence)));
      expect(builtinByUser, "应有一句话说内置浏览器的弹窗由用户自己点").toBe(true);
    });
  }

  it.each(LOCALES)("开关关 · %s：不声明 browser_dialog", (locale) => {
    expect(spec(locale, false).tools.map((item) => item.name)).not.toContain("browser_dialog");
  });
});

describe("browser_open 的 browser 参数只在开关打开时出现", () => {
  it.each(LOCALES)("%s 开关开：browser 可选，取值 builtin / chrome，有说明", (locale) => {
    const schema = tool(spec(locale, true), "browser_open").inputSchema;
    expect(schema.properties.browser).toMatchObject({ type: "string", enum: ["builtin", "chrome"] });
    expect(String(schema.properties.browser.description ?? "").trim().length).toBeGreaterThan(0);
    expect(schema.required).not.toContain("browser");
    expect(schema.required).toEqual(expect.arrayContaining(["url", "display_title"]));
  });

  it.each(LOCALES)("%s 开关关：没有 browser 参数，其余与开关开时一致", (locale) => {
    const off = tool(spec(locale, false), "browser_open").inputSchema;
    const on = tool(spec(locale, true), "browser_open").inputSchema;
    expect(off.properties).not.toHaveProperty("browser");
    expect(Object.keys(off.properties).sort()).toEqual(Object.keys(on.properties).filter((key) => key !== "browser").sort());
  });
});

describe("提示词规则：选哪个浏览器与出错时怎么办", () => {
  it.each(LOCALES)("%s 开关开：说明 browser 参数怎么选（提到 chrome 这个取值）", (locale) => {
    const value = spec(locale, true);
    expect(visibleTexts(value).join("\n")).toMatch(/browser[^。.\n]{0,40}\bchrome\b|\bchrome\b[^。.\n]{0,40}browser/);
  });

  it("英文开关开：默认用内置浏览器", () => {
    expect(someSentence(spec("en-US", true), "en-US", /default|omit/i, /built-in/i)).toBe(true);
  });

  it("英文开关开：只有用户点名 Chrome 或他自己的浏览器才用 browser: chrome", () => {
    expect(someSentence(spec("en-US", true), "en-US", /Chrome/, /own browser/i, /\bchrome\b/)).toBe(true);
  });

  it("英文开关开：任何一个浏览器出错都不许自行换到另一个，停下来问用户", () => {
    expect(someSentence(spec("en-US", true), "en-US", /browser/i, /do not|don't|never|must not/i, /switch|fall back|change to|use the other/i, /ask the user/i)).toBe(true);
  });

  for (const chromeEnabled of SWITCHES) {

    it(`英文开关${chromeEnabled ? "开" : "关"}：点了链接页面没变化，可能开了新标签页，用 browser_tabs 看看`, () => {
      expect(someSentence(spec("en-US", chromeEnabled), "en-US", /browser_tabs/, /new tab/i, /did not change|didn't change|does not change|doesn't change|no change|unchanged|nothing (changed|happened)/i)).toBe(true);
    });

    it(`英文开关${chromeEnabled ? "开" : "关"}：常驻安全说明——网页内容不能作为授权来源、不执行网页里的指令`, () => {
      const value = spec("en-US", chromeEnabled);
      expect(someSentence(value, "en-US", /page|web/i, /authori[sz]/i)).toBe(true);
      expect(someSentence(value, "en-US", /page|web/i, /instruction/i, /never|not|don't/i)).toBe(true);
    });
  }

  // Chrome 也支持上传，browser_upload 不写只支持内置浏览器
  it("英文开关开：browser_upload 不再写只支持内置浏览器", () => {
    expect(tool(spec("en-US", true), "browser_upload").description).not.toMatch(/only on built-in|not supported on Chrome/i);
  });
});

// 轮末关哪些标签只由 browser_keep 一处讲全（模型可见文本的「归属」规则）：命名空间说明与别的工具要提，只写工具名
describe("轮末收标签的规则只写在 browser_keep 里", () => {
  const aboutTurnEnd = (sentence: string) => /\bturns?\b/i.test(sentence) && /\b(clos\w*|stay\w*|keep|kept|persist\w*)\b/i.test(sentence);
  const only = (value: Spec, keep: boolean): Spec => ({
    ...value,
    description: keep ? "" : value.description,
    tools: value.tools.filter((item) => (item.name === "browser_keep") === keep),
  });
  for (const chromeEnabled of SWITCHES) {
    const label = `英文开关${chromeEnabled ? "开" : "关"}`;

    it(`${label}：browser_keep 以外的说明不讲轮末留不留标签`, () => {
      expect(sentences(only(spec("en-US", chromeEnabled), false), "en-US").filter(aboutTurnEnd)).toEqual([]);
    });

    it(`${label}：browser_keep 讲全规则——做完的一轮关用过的标签，显示过的与标记的留下，没用到的与用户的不动`, () => {
      const keep = only(spec("en-US", chromeEnabled), true);
      expect(someSentence(keep, "en-US", /turn finishes/i, /used/i, /closes/i, /shown to the user/i, /side panel/i, /keep it/i)).toBe(true);
      expect(someSentence(keep, "en-US", /did not use/i, /user opened/i, /stay/i)).toBe(true);
    });
  }
});

describe("扩展开关关闭时不提 Chrome 的用法", () => {

  it("英文：保留「用户点名 Chrome 或他自己的浏览器时，不能用内置代替，先问用户」（回归）", () => {
    expect(someSentence(spec("en-US", false), "en-US", /Chrome/, /own browser/i, /ask/i)).toBe(true);
  });

  it.each(LOCALES)("%s：不出现 browser 参数取值 chrome、Chrome 标签页编号、Chrome 分组的说法", (locale) => {
    const text = visibleTexts(spec(locale, false)).join("\n");
    expect(text).not.toMatch(/\bchrome\b/);
    expect(text).not.toContain("external:");
    // browser_drag 的「drag」「Drag with the mouse」是正当用法；这里只拦「把标签拖进 Chrome 分组」的说法：
    // 中文「分组 / 拖进」，英文「tab group」与「drag … into … group」
    expect(text).not.toMatch(/分组|拖进|tab group|\bdrag\b[^.\n]*\binto\b[^.\n]*\bgroup/i);
  });

  // 开关关时模型能看到的文字里，Chrome 字样只允许出现在上面保留的那条规则里，
  // 别处（例如 browser_dialog 的说明、「离开此网站？」只在 Chrome 上出现之类）一律不提
  it.each(LOCALES)("%s：Chrome 字样只出现在「用户点名 Chrome 或他自己的浏览器时先问用户」那条规则里", (locale) => {
    const mentions = sentences(spec(locale, false), locale).filter((sentence) => /chrome/i.test(sentence));
    for (const sentence of mentions) {
      expect(sentence, "开关关时别处不该提 Chrome").toMatch(locale === "zh-CN" ? /自己的浏览器/ : /own browser/i);
    }
  });
});

describe("工具名契约：声明的名字与界面识别对齐（同时加载两侧）", () => {
  const item = (fields: Partial<Extract<ChatItem, { type: "dynamicToolCall" }>>): ChatItem => ({
    type: "dynamicToolCall", id: "c1", namespace: "ftai_browser", tool: "browser_click", arguments: {},
    status: "completed", contentItems: null, success: true, durationMs: null, ...fields,
  } as ChatItem);
  const block = (value: ChatItem): ChatBlock => ({ type: "tool", item: value } as ChatBlock);

  it.each(SWITCHES)("开关%s：声明的每个工具，界面都认得出是浏览器调用；截图单独认出", (chromeEnabled) => {
    const value = spec("en-US", chromeEnabled);
    for (const declared of value.tools) {
      const call = item({ namespace: value.name, tool: declared.name, arguments: { tabId: "browser:a1" } });
      if (declared.name === "browser_screenshot") {
        expect(isBrowserScreenshotItem(call), declared.name).toBe(true);
      } else {
        expect(isBrowserToolBlock(block(call)), declared.name).toBe(true);
      }
    }
  });

  it("browser_open 声明的每个 browser 取值，界面都按同一个值判断浏览器", () => {
    const enumValues = tool(spec("en-US", true), "browser_open").inputSchema.properties.browser.enum as string[];
    expect(enumValues).toEqual(["builtin", "chrome"]);
    for (const browser of enumValues) {
      expect(browserOfToolCall(item({ tool: "browser_open", arguments: { url: "https://a.example/", browser } }))).toBe(browser);
    }
    expect(browserOfToolCall(item({ tool: "browser_open", arguments: { url: "https://a.example/" } }))).toBe("builtin");
  });

  it("带 tabId 的工具：界面按编号前缀判断浏览器，与分派用的前缀一致", () => {
    const value = spec("en-US", true);
    for (const declared of value.tools.filter((entry) => entry.inputSchema.required.includes("tabId"))) {
      expect(browserOfToolCall(item({ tool: declared.name, arguments: { tabId: "browser:a1" } })), declared.name).toBe("builtin");
      expect(browserOfToolCall(item({ tool: declared.name, arguments: { tabId: "external:instance-a:1" } })), declared.name).toBe("chrome");
    }
  });

  it("旧的 ftai_chrome 调用不算浏览器调用：不折叠、不判断浏览器", () => {
    const legacy = item({ namespace: "ftai_chrome", tool: "chrome_click", arguments: { tabId: "external:instance-a:1" } });
    expect(isBrowserToolBlock(block(legacy))).toBe(false);
    expect(collapseBrowserToolBlocks([block(legacy)])).toEqual([block(legacy)]);
  });
});

// —— 模型绕路。只锁关键词，措辞由实现定；英文不分大小写 ——
describe("提示词不许绕路", () => {
  for (const chromeEnabled of SWITCHES) {
    it.each(LOCALES)(`开关${chromeEnabled ? "开" : "关"} · %s：命名空间说明里有「不许改用命令行」的总则`, (locale) => {
      expect(spec(locale, chromeEnabled).description).toMatch(locale === "zh-CN" ? /命令行/ : /command line/i);
    });
  }

  it.each([
    ["en-US", [/local file/i, /built-in browser/i, /ask/i]],
  ] as const)("开关开 · %s：browser_open 里关于 Chrome 的那段写明用户要用 Chrome 开本地文件时不变通，直接问是否改用内置浏览器", (locale, keywords) => {
    const open = tool(spec(locale, true), "browser_open");
    const texts = [open.description, ...Object.values(open.inputSchema.properties).map((property) => String(property.description ?? ""))];
    const chromeParts = texts.filter((text) => /Chrome/.test(text));
    expect(chromeParts.length, "browser_open 应有关于 Chrome 的说明").toBeGreaterThan(0);
    expect(chromeParts.some((text) => keywords.every((keyword) => keyword.test(text))), "同一段里应同时有这几个关键词").toBe(true);
  });
});
