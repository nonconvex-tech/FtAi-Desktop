import { readFileSync } from "node:fs";
import postcss from "postcss";
import { describe, expect, it } from "vitest";
import { DESIGN_TOKENS } from "../packages/plugin-sdk/src/tokens.ts";

/**
 * 插件契约的设计 token 清单（`@ftai/plugin-sdk/tokens`）是承诺：解析应用的样式表，核对清单里的变量都定义在 `:root` 上。
 * 第三方插件的 scoped 样式只认这些变量，应用改名或删掉其中一个时，插件的颜色与圆角会悄悄失效。
 */
const STYLESHEET = new URL("../packages/client/app/src/client/styles/index.css", import.meta.url);

/** 样式表里 `:root` 规则（含 `@layer` 等嵌套里的）定义的 CSS 变量。 */
function rootVariables(css: string): Set<string> {
  const names = new Set<string>();
  postcss.parse(css).walkRules((rule) => {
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
