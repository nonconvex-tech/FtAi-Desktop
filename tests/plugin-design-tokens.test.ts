import { readFileSync } from "node:fs";
import postcss from "postcss";
import { describe, expect, it } from "vitest";
import { DESIGN_TOKENS } from "../packages/plugin-sdk/src/tokens.ts";

/**
 * 插件契约的设计 token 清单（`@ftai/plugin-sdk/tokens`）是承诺：解析应用的样式表，核对清单里的变量都定义在 `:root` 上。
 * 第三方插件的 scoped 样式只认这些变量，应用改名或删掉其中一个时，插件的颜色与圆角会悄悄失效。
 * 取值的真源是设计系统（`@ftai/design-system`），应用样式表经 `@import` 引入它，这里一并解析。
 */
const STYLESHEET = new URL("../packages/client/app/src/client/styles/index.css", import.meta.url);
const DESIGN_SYSTEM = new URL("../packages/design-system/", import.meta.url);
const DESIGN_SYSTEM_EXPORTS: Record<string, string> = JSON.parse(
  readFileSync(new URL("package.json", DESIGN_SYSTEM), "utf8"),
).exports;

/** 样式表与它 `@import` 的设计系统文件里，`:root` 规则（含 `@layer` 等嵌套里的）定义的 CSS 变量。 */
function rootVariables(css: string): Set<string> {
  const names = new Set<string>();
  const root = postcss.parse(css);
  root.walkAtRules("import", (rule) => {
    const specifier = /^["']@ftai\/design-system\/([^"']+)["']/.exec(rule.params)?.[1];
    if (!specifier) return;
    const target = DESIGN_SYSTEM_EXPORTS[`./${specifier}`];
    if (!target) throw new Error(`设计系统没有导出 ${specifier}`);
    for (const name of rootVariables(readFileSync(new URL(target, DESIGN_SYSTEM), "utf8"))) names.add(name);
  });
  root.walkRules((rule) => {
    if (!rule.selectors.includes(":root")) return;
    rule.walkDecls(/^--/, (declaration) => {
      names.add(declaration.prop);
    });
  });
  return names;
}

describe("插件可用的设计 token", () => {
  it("清单里的变量都定义在应用样式表的 :root 上", () => {
    const defined = rootVariables(readFileSync(STYLESHEET, "utf8"));
    expect(DESIGN_TOKENS.map((token) => token.name).filter((name) => !defined.has(name))).toEqual([]);
  });

  it("清单里的变量不重复", () => {
    const names = DESIGN_TOKENS.map((token) => token.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
