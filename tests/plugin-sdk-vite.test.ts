import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bundledPackages, clientDeclaration, externalOf } from "../packages/plugin-sdk/src/vite.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pkg(dir: string, name: string, version: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
  return dir;
}

// 许可声明按这份清单列出插件界面一半随包分发的第三方代码，漏一个就是漏署名，多一个是把开发依赖当成了分发内容。
it("按模块路径里最后一段 node_modules 认包，带作用域的取两段，去重排序；本包源码与虚拟模块不算", () => {
  const root = mkdtempSync(join(tmpdir(), "ftai-sdk-vite-"));
  roots.push(root);
  const store = join(root, "node_modules", ".pnpm");
  const qrcode = pkg(join(store, "qrcode@1.5.4", "node_modules", "qrcode"), "qrcode", "1.5.4");
  const floating = pkg(join(store, "@floating-ui+dom@1.7.6", "node_modules", "@floating-ui", "dom"), "@floating-ui/dom", "1.7.6");
  const nested = pkg(join(qrcode, "node_modules", "dijkstrajs"), "dijkstrajs", "1.0.3");

  expect(bundledPackages([
    join(qrcode, "lib", "browser.js"),
    join(qrcode, "lib", "core", "qrcode.js"),
    join(floating, "dist", "floating-ui.dom.mjs"),
    join(nested, "dijkstra.js"),
    join(root, "packages", "plugins", "x", "src", "client", "index.ts"),
    "\0ftai-dynamic-external:@ftai/client-react",
  ])).toEqual([
    { name: "@floating-ui/dom", version: "1.7.6" },
    { name: "dijkstrajs", version: "1.0.3" },
    { name: "qrcode", version: "1.5.4" },
  ]);
});

it("插件前端的声明：ftai.client 指向预设的产物", () => {
  const external = ["@ftai/client-react", "@ftai/client-app"];
  expect(clientDeclaration({ name: "a", ftai: { client: { entry: "./lib/client.js", external } } })).toEqual({ external, modules: [] });
  expect(clientDeclaration({ name: "b", ftai: { client: { entry: "./lib/client.js" } } })).toEqual({ external: [], modules: [] });
  expect(() => clientDeclaration({ name: "c" })).toThrow(/ftai.client/);
  expect(() => clientDeclaration({ name: "d", ftai: { client: { entry: "./lib/ui.js" } } })).toThrow(/ftai.client.entry/);
});

// 一行提供多个模块名的共享运行时（React 接入时登记 @ftai/client-react 的模块名）：用测试里的表代替 SDK 的表
const SHARED = new Map([["rt", "@x/runtime"], ["rt/jsx", "@x/runtime"]]);

it("提供共享运行时的行：ftai.client.modules 要与 SDK 登记的模块名一致", () => {
  const provider = (modules?: string[]) => ({ name: "@x/runtime", ftai: { client: { entry: "./lib/client.js", ...(modules === undefined ? {} : { modules }) } } });
  expect(clientDeclaration(provider(["rt", "rt/jsx"]), SHARED).modules).toEqual(["rt", "rt/jsx"]);
  expect(() => clientDeclaration(provider(["rt"]), SHARED)).toThrow(/缺 \[rt\/jsx\]/);
  expect(() => clientDeclaration(provider(["rt", "rt/jsx", "other"]), SHARED)).toThrow(/多 \[other\]/);
  expect(() => clientDeclaration(provider(), SHARED)).toThrow(/缺 \[rt, rt\/jsx\]/);
  expect(() => clientDeclaration({ name: "@x/ui", ftai: { client: { entry: "./lib/client.js", modules: ["rt"] } } }, SHARED)).toThrow(/多 \[rt\]/);
});

it("引用共享运行时的模块名留作 require(模块名)，要求声明提供它的行；提供方自己打包", () => {
  const declared = new Set(["@x/runtime"]);
  expect(externalOf("@x/ui", "rt/jsx", declared, SHARED)).toBe("rt/jsx");
  expect(externalOf("@x/ui", "rt", declared, SHARED)).toBe("rt");
  expect(() => externalOf("@x/ui", "rt", new Set(), SHARED)).toThrow(/没有声明提供它的 "@x\/runtime"/);
  expect(externalOf("@x/runtime", "rt", new Set(), SHARED)).toBeNull();
  // 其余规则不变：第三方纯包照常打包，未声明的 @ftai/ 包报错
  expect(externalOf("@x/ui", "qrcode", declared, SHARED)).toBeNull();
  expect(() => externalOf("@x/ui", "@ftai/other", declared, SHARED)).toThrow(/不是应用共享的模块/);
});

it("React 五个模块只由共享行提供；缺声明、未知子路径或旧 dsh 引用在构建前被拒绝", () => {
  const modules = ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client"];
  const declared = new Set(["@ftai/client-react"]);
  for (const source of modules) {
    expect(externalOf("@test/ui", source, declared)).toBe(source);
    expect(() => externalOf("@test/ui", source, new Set())).toThrow(/没有声明/);
    expect(externalOf("@ftai/client-react", source, new Set())).toBeNull();
  }
  expect(clientDeclaration({ name: "@ftai/client-react", ftai: { client: { entry: "./lib/client.js", modules } } }).modules).toEqual(modules);
  expect(() => clientDeclaration({ name: "@ftai/client-react", ftai: { client: { entry: "./lib/client.js", modules: modules.slice(1) } } })).toThrow(/缺/);
  expect(() => externalOf("@test/ui", "react-dom/server", declared)).toThrow(/不是应用共享的模块/);
  expect(() => externalOf("@test/ui", "@deepseek-ai/dsh-client-store", declared)).toThrow(/不是应用共享的模块/);
  expect(externalOf("@test/ui", "@ftai/plugin-sdk/app", new Set(["@ftai/client-app"]))).toBe("@ftai/client-app");
});

it("迁移期入口已撤回，不能悄悄打包旧命名空间", () => {
  for (const source of ["@ftai/plugin-sdk/react", "@ftai/plugin-sdk/react-features", "@ftai/plugin-sdk-internal/react"])
    expect(() => externalOf("@acme/plugin", source, new Set(["@ftai/client-app"])) ).toThrow("迁移入口已退役");
});

// 移除提供方后，不能通过旧行名或显式 external 把 Vue 重新接进正式 SDK。
it("Vue 的直接引用、运行时子路径和 SFC 均给出移植提示，显式声明也不能绕过", () => {
  for (const source of ["vue", "vue/dist/vue.runtime.esm-bundler.js", "@vue/runtime-core", "@vue/runtime-dom", "@vue/reactivity", "./View.vue"]) {
    for (const id of ["@x/ui", "@ftai/client-react", "@ftai/client-vue"]) {
      expect(() => externalOf(id, source, new Set([source, "@ftai/client-vue"])) ).toThrow("Vue 界面已不受支持");
    }
  }
});
