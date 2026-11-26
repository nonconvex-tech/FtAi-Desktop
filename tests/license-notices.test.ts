import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 第三方声明是「随包发布的法律文本」，它由 `scripts/build/generate-license-notices.mjs`
 * 生成、提交进仓库。这里不做端到端重算（需要 pnpm 与完整 node_modules），只钉住
 * 生成契约里那些一旦被破坏就再也发现不了的形状：声明头、每个包的条目结构、
 * 条目里必须给出许可原文或明确说明没有随包许可文件、以及归一化后的行尾形态。
 *
 * 注意不能靠 `---` 切分条目：许可原文自身就可能含 `---`（markdown 分隔线），
 * 按分隔线切会把一份许可劈成多块。条目边界只认包声明行。
 */
const noticesPath = fileURLToPath(
  new URL("../packages/client/app/src/client/assets/licenses/third-party-notices.txt", import.meta.url),
);
const notices = readFileSync(noticesPath, "utf8");

const HEADER =
  "THE FOLLOWING SETS FORTH ATTRIBUTION NOTICES FOR THIRD PARTY SOFTWARE " +
  "THAT MAY BE CONTAINED IN PORTIONS OF THIS PRODUCT.";

const PACKAGE_LINE = /^The following software may be included in this product: (\S+) \((.+)\)\.$/gm;
const entries = [...notices.matchAll(PACKAGE_LINE)].map((match, index, all) => ({
  key: `${match[1]}@${match[2]}`,
  body: notices.slice(match.index + match[0].length, all[index + 1]?.index ?? notices.length),
}));

describe("第三方许可声明", () => {
  it("以标准声明头开头", () => {
    expect(notices.startsWith(`${HEADER}\n`)).toBe(true);
  });

  it("列出了随包依赖的条目，且条目之间用分隔线隔开", () => {
    // 数量下限只为拦住「生成脚本被改成空跑」这类退化；具体数字由依赖树决定，
    // 所以不写死，免得每次加依赖都要改测试。
    expect(entries.length).toBeGreaterThan(100);
    expect(notices.split("\n\n---\n\n").length).toBeGreaterThan(entries.length);
  });

  it("每个条目要么给出许可原文，要么说明没有随包许可文件", () => {
    const incomplete = entries.filter(
      (entry) =>
        !entry.body.includes("contains the following license and notice below") &&
        !entry.body.includes("no separate license file is shipped"),
    );
    expect(incomplete.map((entry) => entry.key)).toEqual([]);
  });

  it("同一个包在清单里只出现一次", () => {
    const keys = entries.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("正式清单包含 React 和纯国际化依赖，不把旧 Vue 回归夹具写成产品依赖", () => {
    const names = entries.map(entry => entry.key.slice(0, entry.key.lastIndexOf("@")));
    expect(names).toEqual(expect.arrayContaining(["react", "react-dom", "@intlify/core-base"]));
    expect(names.filter(name => /^(?:vue(?:-|$)|pinia$|reka-ui$|@vue\/|@vueuse\/|@tabler\/icons-vue$|@tanstack\/vue-query$)/.test(name))).toEqual([]);
  });

  it("文本已归一化：无 CRLF、无连续空行", () => {
    expect(notices).not.toContain("\r");
    expect(notices).not.toMatch(/\n{3,}/);
    expect(notices.endsWith("\n")).toBe(true);
  });
});
