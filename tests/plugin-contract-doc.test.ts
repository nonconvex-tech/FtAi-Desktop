import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DOCS, render } from "../scripts/build/plugin-contract-doc.mjs";

/** 插件契约文档与移植指南里由代码生成的部分（宿主服务表、对照表等）与代码一致；不一致时运行 `node scripts/build/plugin-contract-doc.mjs`。 */
describe("插件契约文档", () => {
  it.each(DOCS.map((doc) => [doc.path, doc.sections] as const))("%s 的生成区与代码一致", (path, sections) => {
    const doc = readFileSync(path, "utf8");
    expect(render(doc, sections) === doc, "运行 node scripts/build/plugin-contract-doc.mjs 更新文档").toBe(true);
  });
});
