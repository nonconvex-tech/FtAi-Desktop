import { describe, expect, it } from "vitest";
import { browserDynamicTools, browserToolPrompts } from "./helpers/browser-tool-harness";
import type { AppLocale } from "@/i18n";

/**
 * 工具声明与提示词（扩展开关开 / 关 × 中英文四份）。
 *
 * - 所有工具（含 browser_dialog）都没有 `consequence` 参数，说明文字里也不提它；
 * - `browser_upload` 不再写「只支持内置浏览器」，开关打开时也不说 Chrome 不支持上传；
 * - 确认策略（系统提示词里浏览器的确认策略段）：codex 四档（必须用户亲手做 / 动手前必须问 / 事先授权可直接做、否则问 / 不用问）
 *   +「怎么问」，以及我们加的四条；
 * - 不再出现与新规则冲突的旧说法（「会改动 Chrome 页面的动作需要用户审批」「accept 按 consequence 判断」）；
 * - 命名空间说明含延迟加载工具索引；工具数为开关开 19、关 18。
 * 提示词只锁关键词与关键内容同在一处，不锁措辞。Chrome 离开页那一条只在开关打开时出现（开关关闭不提 Chrome 的用法）。
 */

type Tool = { type: "function"; name: string; description: string; inputSchema: { properties: Record<string, any>; required: string[] } };
type Spec = { type: "namespace"; name: string; description: string; tools: Tool[] };

// 给模型的说明只有英文一份（在 Rust 宿主的 browser 插件里）
const LOCALES: AppLocale[] = ["en-US"];
const SWITCHES = [true, false];

function spec(locale: AppLocale, chromeEnabled: boolean): Spec {
  return (browserDynamicTools as unknown as (l: AppLocale, o: { chromeEnabled: boolean }) => Spec)(locale, { chromeEnabled });
}
const tool = (value: Spec, name: string) => value.tools.find((item) => item.name === name)!;
/** 模型能看到的全部文字：命名空间说明、每个工具说明、每个参数说明。 */
const visibleText = (value: Spec) => [
  value.description,
  ...value.tools.flatMap((item) => [item.description, ...Object.values(item.inputSchema.properties).map((property) => String(property.description ?? ""))]),
].join("\n");

for (const chromeEnabled of SWITCHES) {
  for (const locale of LOCALES) {
    const label = `开关${chromeEnabled ? "开" : "关"} · ${locale}`;

    describe(`${label}：没有 consequence`, () => {
      it("没有任何工具声明 consequence 参数，也不把它列为必填", () => {
        for (const item of spec(locale, chromeEnabled).tools) {
          expect(Object.keys(item.inputSchema.properties), item.name).not.toContain("consequence");
          expect(item.inputSchema.required, item.name).not.toContain("consequence");
        }
      });

      it("模型能看到的文字里不再出现 consequence，也不再让模型自报 mutating / readonly", () => {
        const text = visibleText(spec(locale, chromeEnabled));
        expect(text).not.toMatch(/consequence/i);
        expect(text).not.toMatch(/mutating|readonly/);
      });

      it("工具数：开关开 21、关 20（含 browser_drag、browser_show、browser_keep）", () => {
        expect(spec(locale, chromeEnabled).tools).toHaveLength(chromeEnabled ? 21 : 20);
      });

      it("命名空间说明包含延迟加载工具索引（已放宽 0.12 的 1024 字符上限）", () => {
        // 0.14 Rust 宿主不再限制动态工具命名空间为 1024 字符，通用指南移入 tool:browser
        expect(spec(locale, chromeEnabled).description).toContain("tool_search");
      });
    });

    // 站点进入与文件上传的系统审批规则统一收归 confirmationPolicy，不再在工具描述里重复内联；
    // 开关打开时 browser_upload 只需补充说明 Chrome 标签页沿用同一套审批规则
    describe(`${label}：browser_upload 两种浏览器都支持`, () => {
      it("说明不再写只支持内置浏览器、不再说会返回 browser_action_unsupported；上传系统审批由 confirmationPolicy 声明", () => {
        const description = tool(spec(locale, chromeEnabled), "browser_upload").description;
        expect(description).not.toMatch(locale === "zh-CN" ? /只支持内置/ : /only on built-in|only .{0,20}built-in browser tabs/i);
        expect(description).not.toContain("browser_action_unsupported");
        expect(description).not.toMatch(locale === "zh-CN" ? /不支持上传/ : /not supported/i);
        if (chromeEnabled) {
          expect(description).toMatch(locale === "zh-CN" ? /Chrome.{0,20}审批/ : /Chrome tabs?.{0,30}approval rules/i);
        }
        expect(browserToolPrompts(locale).confirmationPolicy).toMatch(
          locale === "zh-CN" ? /上传.{0,30}系统.{0,10}(审批|允许)/ : /uploading files.{0,60}approved by the system/i,
        );
      });
    });

    // 确认策略管所有浏览器动作，是系统提示词里单独的一段（confirmationPolicy）；
    // 放宽 1024 上限后，内置弹窗与 Chrome 离开页等通用规则由 browser_tabs 移入 tool:browser（namespace / namespaceWithChrome）
    describe(`${label}：确认策略段`, () => {
      const zh = locale === "zh-CN";
      const namespaceDesc = () => spec(locale, chromeEnabled).description;
      const policy = () => browserToolPrompts(locale).confirmationPolicy;

      it.each([
        ["第一档：必须用户亲手做", zh ? /必须(由)?用户(亲手|自己)/ : /(must|should) be done by the user|only the user can|user must (do|handle|complete)/i],
        ["第二档：动手前必须问", zh ? /(动手|操作|执行)前.{0,6}(必须|要|先).{0,6}(问|确认)/ : /(must|always) (ask|confirm with) the user before|ask (the user )?before (you )?(act|do|tak)/i],
        ["第三档：事先授权可直接做、否则问", zh ? /(事先|预先|已经|明确).{0,6}(授权|同意)/ : /(already|explicitly|pre-?|prior).{0,12}(authori[sz]|agree|approv|consent)/i],
        ["第四档：不用问", zh ? /(不用问|不必问|无需(询问|确认))/ : /(no need to|don't need to|do not need to|without) ask/i],
        ["怎么问", zh ? /(怎么问|如何(询问|问))/ : /how to ask/i],
        ["危险动作举例：删除、付款、发消息、提交表单", zh ? /删除.{0,40}(付款|支付)|(付款|支付).{0,40}删除/ : /delet.{0,80}pay|pay.{0,80}delet/i],
      ])("%s", (_label, pattern) => {
        expect(policy()).toMatch(pattern);
      });

      it("我们加的规则：内置浏览器的网页弹窗只能由用户点", () => {
        expect(namespaceDesc()).toMatch(zh ? /内置浏览器的(网页)?弹窗.{0,30}用户/ : /built-in browser.{0,60}dialog.{0,80}user|dialog.{0,60}built-in browser.{0,80}user/i);
      });

      it("我们加的规则：进入新站点、上传由系统问用户；被用户或自动审查拒绝后不要换个说法再要，换思路或在对话里问用户", () => {
        const text = policy();
        expect(text).toMatch(zh ? /(新站点|进入.{0,6}站点)/ : /new site|site access/i);
        expect(text).toMatch(zh ? /上传/ : /upload/i);
        // 确认策略措辞与运行时一致（automated review），兼容 automatic/automated review
        expect(text).toMatch(zh ? /自动审查/ : /auto(?:matic|mated)?[- ]review/i);
        expect(text).toMatch(zh ? /换个说法/ : /rephras|reword|ask again|same request/i);
        expect(text).toMatch(zh ? /换思路/ : /different approach|another approach|change (your )?approach/i);
      });

      it("我们加的规则：用户允许了某个站点，不等于同意在这个站点上做「动手前必须问」的事", () => {
        expect(policy()).toMatch(zh ? /允许.{0,12}(站点|网站).{0,30}不等于/ : /allow.{0,60}(site|website).{0,80}(does not|doesn't|is not|isn't).{0,20}(mean|consent|agree|approv)/i);
      });

      if (chromeEnabled) {
        it("我们加的规则（只在开关打开时）：Chrome 上离开有未保存内容的页（「离开此网站？」点确定）算删除数据，动手前必须问", () => {
          const text = namespaceDesc();
          expect(text).toMatch(zh ? /离开.{0,30}未保存|未保存.{0,30}离开/ : /leav.{0,60}unsaved|unsaved.{0,60}leav/i);
          expect(text).toMatch(zh ? /删除(数据)?/ : /delet/i);
        });
      }
    });

    // 确认策略补项，照 codex 的清单补齐；只锁关键内容，不锁措辞
    describe(`${label}：确认策略补项`, () => {
      const zh = locale === "zh-CN";
      const policy = () => browserToolPrompts(locale).confirmationPolicy;
      it.each([
        ["改本机系统设置：VPN", zh ? /VPN/ : /VPN/],
        ["改本机系统设置：系统安全设置", zh ? /系统.{0,4}设置/ : /system (security )?settings/i],
        ["改本机系统设置：电脑密码", zh ? /(电脑|系统|开机|登录)密码/ : /(computer|device|login|system) password/i],
        ["运行刚下载的软件", zh ? /(运行|打开|安装).{0,8}(刚)?下载/ : /(run|open|install).{0,40}download/i],
        ["把生成的代码输入网页里的终端 / 编辑器 / 开发者工具", zh ? /代码.{0,40}(终端|编辑器|开发者工具)/ : /code.{0,80}(terminal|editor|developer tools|devtools)/i],
        // 英文说明里本来就有 like / react 这类词（「references like @e1」「dropdowns react」），要连着帖子、评论或表情才算
        ["点赞或表情回应", zh ? /(点赞|表情回应)/ : /\b(like|upvote|react)(s|ing)?\b.{0,40}\b(posts?|comments?)\b|emoji|reaction/i],
        ["编辑公开的帖子", zh ? /(编辑|修改).{0,10}(公开)?.{0,4}(帖子|发帖|动态)/ : /edit.{0,40}post/i],
        ["访问嵌入了敏感数据的网址也算发送", zh ? /网址.{0,30}敏感|敏感.{0,30}网址/ : /(URL|link).{0,80}sensitive|sensitive.{0,80}(URL|link)/i],
        ["登录时被重定向到别处要确认", zh ? /登录.{0,30}(重定向|跳转)|(重定向|跳转).{0,30}登录/ : /(sign|log).?in.{0,80}redirect|redirect.{0,80}(sign|log).?in/i],
        ["用已存凭据登录要确认", zh ? /(已存|已保存|保存的|存好的).{0,6}(凭据|密码|账号)/ : /saved (credentials|passwords?|logins?)/i],
        ["取消预约算删除", zh ? /取消.{0,4}预约/ : /cancel.{0,30}(booking|appointment|reservation)/i],
      ])("%s", (_label, pattern) => {
        expect(policy()).toMatch(pattern);
      });

      it("补项之后命名空间说明包含延迟索引（已放宽 0.12 的 1024 字符上限）", () => {
        // 0.14 Rust 宿主不再限制动态工具命名空间为 1024 字符
        expect(spec(locale, chromeEnabled).description).toContain("tool_search");
      });
    });

    // 站点进入（含前进/后退）与上传的系统审批规则不在
    // browser_open / browser_navigate / browser_upload 描述里重复内联，统一由 confirmationPolicy 声明一次，
    // 预设措辞不用旧的 "full access"，与运行时一致："when approval is automatic, automated review decides; when approval is turned off, nothing is asked"
    describe(`${label}：站点与上传审批统一收归 confirmationPolicy`, () => {
      const zh = locale === "zh-CN";
      it("confirmationPolicy 统一写明进新站点（含前进/后退）与上传由系统审批，且措辞对齐运行时审批模式", () => {
        const policy = browserToolPrompts(locale).confirmationPolicy;
        if (zh) {
          expect(policy).toMatch(/新站点/);
          expect(policy).toMatch(/前进|后退/);
          expect(policy).toMatch(/上传/);
          expect(policy).toMatch(/自动审查/);
          expect(policy).toMatch(/关闭审批|不询问/);
          expect(policy).not.toMatch(/完全访问/);
        } else {
          expect(policy).toMatch(/entering a new site/i);
          expect(policy).toMatch(/back\/forward navigation/i);
          expect(policy).toMatch(/uploading files.{0,40}approved by the system/i);
          expect(policy).toMatch(/when approval is automatic,\s*automated review decides/i);
          expect(policy).toMatch(/when approval is turned off,\s*nothing is asked/i);
          expect(policy).not.toMatch(/full access/i);
        }
      });

      it.each(["browser_open", "browser_navigate", "browser_upload"])("%s：工具描述不再内联重复进站点/上传的系统审批段与旧预设措辞", (name) => {
        const description = tool(spec(locale, chromeEnabled), name).description;
        if (zh) {
          expect(description).not.toMatch(/尚未(被)?允许|自动审查|完全访问|换个说法/);
        } else {
          expect(description).not.toMatch(/not (yet )?(been )?allowed|hasn't been allowed|isn't allowed yet|not allowed yet/i);
          expect(description).not.toMatch(/auto(?:matic|mated)?[- ]?review/i);
          expect(description).not.toMatch(/full access/i);
          expect(description).not.toMatch(/when approval is (automatic|turned off)/i);
          expect(description).not.toMatch(/rephras(e|ing) and ask again/i);
        }
      });

      if (chromeEnabled) {
        it("Chrome 段落里不再重复站点审批的旧说法", () => {
          const text = visibleText(spec(locale, chromeEnabled));
          if (zh) {
            expect(text).not.toContain("进入新站点需要用户审批");
            expect(text).not.toContain("未放行的站点要用户审批");
          } else {
            expect(text).not.toMatch(/entering a new site requires the user's approval/i);
            expect(text).not.toMatch(/unapproved sites request approval/i);
          }
        });
      }
    });

    describe(`${label}：不再出现与新规则冲突的旧说法`, () => {
      it("没有「会改动 Chrome 页面的动作需要用户审批」「accept 按 consequence 判断」「填 mutating 会停下来请用户确认」这类说法", () => {
        const text = visibleText(spec(locale, chromeEnabled));
        if (locale === "zh-CN") {
          expect(text).not.toContain("会改动 Chrome 页面的动作需要用户审批");
          expect(text).not.toMatch(/accept 按 consequence/);
          expect(text).not.toContain("mutating");
        } else {
          expect(text).not.toMatch(/actions that change a Chrome page need the user's approval/i);
          expect(text).not.toMatch(/accept (is )?(judged|decided) by consequence/i);
          expect(text).not.toContain("mutating");
        }
      });
    });
  }
}

describe("browser_dialog 的参数（只在开关开时声明）", () => {
  it.each(LOCALES)("%s：没有 consequence，必填只有 tabId 与 action（加 display_title）", (locale) => {
    const schema = tool(spec(locale, true), "browser_dialog").inputSchema;
    expect(Object.keys(schema.properties).sort()).toEqual(["action", "display_title", "tabId", "text"]);
    expect([...schema.required].sort()).toEqual(["action", "display_title", "tabId"]);
  });
});
