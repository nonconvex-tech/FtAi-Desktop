/**
 * 页面启动壳（packages/client/shell）：加载器与框架无关，这里换上不依赖 React 的最小渲染器与 Node 里的假页面，
 * 产物与 SDK 的 Vite 预设同一格式。要守住的：替换应用时引用它的插件一并换代，
 * 连续十轮注册、监听与样式不累积，停用再启用拿到的仍是当前的应用；替换应用时先卸载旧的、再撤销插件，新的等这一轮的行都
 * 激活之后再挂。
 */
import { runInContext, createContext } from "node:vm";
import { Context } from "cordis";
import { describe, expect, it } from "vitest";
import { cordisHost, RendererMount } from "../packages/client/shell/src/cordis.ts";
import { coreGraph, composeGraph, parseBundled } from "../packages/client/shell/src/bundled.ts";
import { Entries, type Page } from "../packages/client/shell/src/entries.ts";
import type { Graph, GraphRow } from "../packages/client/shell/src/graph.ts";
import { ModuleSystem } from "../packages/client/shell/src/modules.ts";
import { parseEngineRows } from "../packages/client/shell/src/rust-source.ts";

/**
 * 产物：与 SDK 的 Vite 预设一样包在 `window.__ModuleLoader__.load` 里，样式在 factory 执行时注入并标上 `data-plugin`；
 * 提供共享运行时的行另外登记模块名（`modules`）。
 */
function bundle(id: string, body: string, css = "", modules: readonly string[] = []): string {
  const style = css === "" ? "" : `const style = document.createElement("style"); style.setAttribute("data-plugin", ${JSON.stringify(id)}); style.textContent = ${JSON.stringify(css)}; document.head.append(style);`;
  const provided = modules.length > 0 ? ` modules: ${JSON.stringify(modules)},` : "";
  return `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)},${provided} factory: (require) => { var module = { exports: {} }; var exports = module.exports;\n${body}\n${style}\nreturn module.exports; } });`;
}

interface FakeStyle {
  readonly plugin: string;
}

/** 插件写给测试看的记录：插件拿到的应用版本、各版本应用里登记的功能、监听被调用的次数，以及挂载与登记的先后。 */
interface Probe {
  versions: number[];
  features: Record<number, Set<string>>;
  pings: number;
  events: string[];
}

/** Node 里的页面：脚本按地址取自 `scripts`，在同一个 vm 上下文里执行；样式记在数组里。 */
class FakePage implements Page {
  readonly scripts = new Map<string, string>();
  styles: FakeStyle[] = [];
  readonly probe: Probe = { versions: [], features: {}, pings: 0, events: [] };
  private readonly context;

  constructor(modules: ModuleSystem) {
    const head = { append: (element: { attributes: Record<string, string> }) => { this.styles.push({ plugin: element.attributes["data-plugin"] ?? "" }); } };
    const document = {
      head,
      createElement: () => {
        const attributes: Record<string, string> = {};
        return { attributes, textContent: "", setAttribute: (name: string, value: string) => { attributes[name] = value; } };
      },
    };
    this.context = createContext({ window: { __ModuleLoader__: modules.loader }, document, probe: this.probe, setTimeout });
  }

  async loadScript(url: string): Promise<void> {
    const code = this.scripts.get(url);
    if (code === undefined) throw new Error(`404 ${url}`);
    runInContext(code, this.context);
  }

  removeStyles(id: string): void {
    this.styles = this.styles.filter(style => style.plugin !== id);
  }

  stylesOf(id: string): number {
    return this.styles.filter(style => style.plugin === id).length;
  }
}

/** 应用这一行：提供 SDK 的导出（版本）、功能注册服务与渲染器，同 `@ftai/client-app`。 */
function appBundle(version: number): string {
  return bundle("app", `
    exports.version = ${String(version)};
    exports.default = {
      name: "app",
      apply(ctx) {
        const features = new Set();
        probe.features[${String(version)}] = features;
        ctx.reflect.provide("features", {
          register(id) {
            features.add(id);
            return () => {
              features.delete(id);
              probe.events.push("unregister " + id + "@${String(version)}");
            };
          },
        });
        ctx.reflect.provide("uiRenderer", {
          mount(container) {
            container.mounted.push(${String(version)});
            // 挂载时已经登记的功能：应用挂上时恢复右栏快照，要先认得插件注册的标签
            probe.events.push("mount ${String(version)} " + [...features].sort().join(","));
            return () => {
              container.unmounted.push(${String(version)});
              probe.events.push("unmount ${String(version)}");
            };
          },
        });
      },
    };`, ".app {}");
}

/** 引用应用模块的插件：拿到的版本记进 probe，经应用的服务登记功能、监听事件，带样式。 */
const pluginA = bundle("plugin-a", `
  const app = require("app/client");
  exports.default = {
    name: "plugin-a",
    inject: ["features"],
    apply(ctx) {
      probe.versions.push(app.version);
      ctx.effect(() => ctx.features.register("a"));
      ctx.on("probe/ping", () => { probe.pings += 1; });
    },
  };`, ".a {}");

/** 只用应用的服务、不引用它模块的插件：由 Cordis 自己级联。 */
const pluginB = bundle("plugin-b", `
  exports.default = {
    name: "plugin-b",
    inject: ["features"],
    apply(ctx) {
      ctx.effect(() => ctx.features.register("b"));
      ctx.on("probe/ping", () => { probe.pings += 1; });
    },
  };`);

function row(id: string, url: string, external: readonly string[] = []): GraphRow {
  return { id, url, rev: url, external, role: "core" };
}

function graphOf(appUrl: string, withA = true): Graph {
  return {
    rows: [
      row("app", appUrl),
      ...(withA ? [row("plugin-a", "plugin-a", ["app"])] : []),
      row("plugin-b", "plugin-b"),
    ],
  };
}

function setup(settleMs = { core: 2000, bundled: 2000 }) {
  const modules = new ModuleSystem({});
  const page = new FakePage(modules);
  const root = new Context();
  const container = { mounted: [] as number[], unmounted: [] as number[] };
  // 同入口：初次启动算一轮，测试在第一次对账之后 release
  const mount = new RendererMount(root, container as unknown as HTMLElement);
  const entries = new Entries({ modules, host: cordisHost(root), page, mount, settleMs });
  page.scripts.set("app@1", appBundle(1));
  page.scripts.set("plugin-a", pluginA);
  page.scripts.set("plugin-b", pluginB);
  return { modules, page, root, entries, container, mount };
}

/** 发一次测试用的事件；它不在 Cordis 的事件表里。 */
function ping(root: Context): void {
  (root as unknown as { emit(name: string): void }).emit("probe/ping");
}

/** 等 Cordis 把级联的重新激活做完（服务重新提供后，依赖它的插件在微任务里重新 apply）。 */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe("页面启动壳", () => {
  it("替换应用十轮：引用它的插件拿到新的导出，注册、监听、样式与挂载都不累积", async () => {
    const { page, root, entries, container, mount } = setup();
    expect(await entries.sync(graphOf("app@1"))).toEqual([]);
    mount.release();
    await settle();
    expect(container.mounted).toEqual([1]);
    expect(page.probe.versions).toEqual([1]);

    for (let version = 2; version <= 11; version += 1) {
      page.scripts.set(`app@${String(version)}`, appBundle(version));
      expect(await entries.sync(graphOf(`app@${String(version)}`))).toEqual([]);
      await settle();
      expect(page.probe.versions.at(-1)).toBe(version);
      expect([...page.probe.features[version] ?? []].sort()).toEqual(["a", "b"]);
      // 旧版应用里的登记都已撤销
      expect(page.probe.features[version - 1]?.size).toBe(0);
      expect(container.mounted.length - container.unmounted.length).toBe(1);
      expect(container.mounted.at(-1)).toBe(version);
      expect(page.stylesOf("app")).toBe(1);
      expect(page.stylesOf("plugin-a")).toBe(1);
      const before = page.probe.pings;
      ping(root);
      expect(page.probe.pings - before).toBe(2);
    }
    // 插件 a 每轮重新物化一次；插件 b 不引用应用的模块，只由 Cordis 重新激活
    expect(page.probe.versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(entries.pending()).toEqual([]);
  });

  it("停用再启用：撤销时回收登记与样式，启用后拿到的是当前的应用", async () => {
    const { page, entries } = setup();
    await entries.sync(graphOf("app@1"));
    page.scripts.set("app@2", appBundle(2));
    await entries.sync(graphOf("app@2"));
    await settle();

    expect(await entries.sync(graphOf("app@2", false))).toEqual([]);
    expect([...page.probe.features[2] ?? []]).toEqual(["b"]);
    expect(page.stylesOf("plugin-a")).toBe(0);

    expect(await entries.sync(graphOf("app@2"))).toEqual([]);
    expect(page.probe.versions.at(-1)).toBe(2);
    expect([...page.probe.features[2] ?? []].sort()).toEqual(["a", "b"]);
    expect(page.stylesOf("plugin-a")).toBe(1);
  });

  it("取不到新产物时正在运行的保持原样，下一次对账再取", async () => {
    const { page, entries, container, mount } = setup();
    await entries.sync(graphOf("app@1"));
    mount.release();
    await settle();

    const failures = await entries.sync(graphOf("app@missing"));
    expect(failures.map(failure => failure.id)).toEqual(["app"]);
    expect(container.mounted).toEqual([1]);
    expect(container.unmounted).toEqual([]);
    expect([...page.probe.features[1] ?? []].sort()).toEqual(["a", "b"]);

    page.scripts.set("app@missing", appBundle(2));
    expect(await entries.sync(graphOf("app@missing"))).toEqual([]);
    await settle();
    expect(container.mounted.at(-1)).toBe(2);
  });

  it("插件启动出错时不留半截的实例，下一次对账重试", async () => {
    const { page, root, entries } = setup();
    page.scripts.set("broken", bundle("broken", `
      exports.default = { name: "broken", apply(ctx) { ctx.on("probe/ping", () => { probe.pings += 1; }); if (!globalThis.fixed) throw new Error("boom"); } };`));
    const graph: Graph = { rows: [...graphOf("app@1").rows, row("broken", "broken")] };
    const failures = await entries.sync(graph);
    expect(failures.map(failure => failure.id)).toEqual(["broken"]);
    const before = page.probe.pings;
    ping(root);
    // 只有 a、b 两个监听：出错插件登记的监听随它的实例撤销
    expect(page.probe.pings - before).toBe(2);
  });

  it("不替换应用的对账（插件开关）不重新挂载", async () => {
    const { page, entries, container, mount } = setup();
    await entries.sync(graphOf("app@1"));
    mount.release();
    expect(await entries.sync(graphOf("app@1", false))).toEqual([]);
    expect(await entries.sync(graphOf("app@1"))).toEqual([]);
    expect(container.mounted).toEqual([1]);
    expect(container.unmounted).toEqual([]);
    expect([...page.probe.features[1] ?? []].sort()).toEqual(["a", "b"]);
  });

  it("没登记的模块与循环引用报错", () => {
    const modules = new ModuleSystem({ shared: { ok: true } });
    modules.register("x", require => ({ shared: require("shared"), y: require("y") }));
    expect(() => modules.materialize("x")).toThrow(/neither a platform module nor a loaded row/);
    modules.register("y", require => require("x"));
    expect(() => modules.materialize("x")).toThrow(/requires itself/);
  });

  // React 这类共享运行时一份要给出几个说明符（react、react/jsx-runtime……），一行登记多个模块名
  it("一行登记多个模块名：引用这些名字取它的 modules，换代与移除按这一行算", async () => {
    const { page, entries } = setup();
    const runtime = (version: number): string => bundle("runtime", `
      exports.modules = { rt: { version: ${String(version)} }, "rt/jsx": { version: ${String(version)} } };
      exports.default = { name: "runtime", apply() {} };`, "", ["rt", "rt/jsx"]);
    // ui 在图里声明了提供方；bare 没声明，只靠物化时记下的依赖边换代
    const consumer = (id: string): string => bundle(id, `
      const rt = require("rt");
      const jsx = require("rt/jsx");
      exports.default = { name: ${JSON.stringify(id)}, apply() { probe.versions.push(rt.version * 10 + jsx.version); } };`);
    page.scripts.set("runtime@1", runtime(1));
    page.scripts.set("runtime@2", runtime(2));
    page.scripts.set("ui", consumer("ui"));
    page.scripts.set("bare", consumer("bare"));
    const graph = (url: string | undefined): Graph => ({
      rows: [...(url === undefined ? [] : [row("runtime", url)]), row("ui", "ui", ["runtime"]), row("bare", "bare")],
    });

    expect(await entries.sync(graph("runtime@1"))).toEqual([]);
    expect(page.probe.versions).toEqual([11, 11]);
    expect(await entries.sync(graph("runtime@2"))).toEqual([]);
    expect(page.probe.versions).toEqual([11, 11, 22, 22]);

    // 提供方移出启动图：它的模块名随之注销，引用者再激活时取不到
    const failures = await entries.sync(graph(undefined));
    expect(failures.map(failure => failure.id).sort()).toEqual(["bare", "ui"]);
    expect(String(failures[0]?.error)).toMatch(/requires "rt", which is neither a platform module nor a loaded row/);
  });

  it("模块名有两个提供方或与平台模块同名时拒绝登记；同一行再登记以这一次的模块名为准", () => {
    const modules = new ModuleSystem({ cordis: {} });
    modules.register("a", () => ({ modules: { m: 1 } }), ["m"]);
    expect(() => { modules.register("b", () => ({}), ["m"]); }).toThrow(/"a" already provides/);
    expect(() => { modules.register("b", () => ({}), ["cordis"]); }).toThrow(/platform module/);
    expect(modules.registered("b")).toBe(0);

    modules.register("a", () => ({ modules: { n: 2 } }), ["n"]);
    modules.register("old", require => require("m"));
    expect(() => modules.materialize("old")).toThrow(/requires "m", which is neither/);
    modules.register("new", require => require("n"));
    expect(modules.materialize("new")).toBe(2);
    expect([...modules.references("new")]).toEqual(["a"]);

    modules.register("empty", () => ({}), ["x"]);
    modules.register("user", require => require("x"));
    expect(() => modules.materialize("user")).toThrow(/do not provide modules\["x"\]/);
  });
});

describe("启动图的来源", () => {
  const manifest = JSON.stringify({
    watch: false,
    rows: [
      { id: "react", url: "assets/plugins/react/client.js", rev: "r", external: [], core: true },
      { id: "app", url: "assets/plugins/app/client.js", rev: "a", external: ["react"], core: true },
      { id: "bundled-a", url: "assets/plugins/bundled-a/client.js", rev: "1", external: ["app"], core: false },
      { id: "bundled-b", url: "assets/plugins/bundled-b/client.js", rev: "2", external: ["app"], core: false },
    ],
  });
  const installed = { id: "third", url: "client/third/client.js?rev=t", rev: "t", external: ["app"] };

  it("宿主的一帧：一方插件只有名字，用户装的带产物，写错的行报错", () => {
    expect(parseEngineRows(JSON.stringify({ rows: [{ id: "bundled-a", bundled: true }, installed] })))
      .toEqual([{ id: "bundled-a", bundled: true }, { ...installed, role: "installed" }]);
    expect(() => parseEngineRows(JSON.stringify({ rows: [{ id: "x", url: "u", rev: "r" }] }))).toThrow(/invalid row/);
    expect(() => parseEngineRows(JSON.stringify({ rows: [{ bundled: true }] }))).toThrow(/invalid row/);
    expect(() => parseEngineRows("[]")).toThrow(/invalid graph/);
  });

  it("应用自己的行总在最前面，一方插件只加载宿主启用了的，清单里没有的报出来", () => {
    const bundled = parseBundled(manifest);
    expect(coreGraph(bundled).rows.map(({ id, role }) => [id, role])).toEqual([["react", "core"], ["app", "core"]]);
    const engine = parseEngineRows(JSON.stringify({ rows: [{ id: "bundled-b", bundled: true }, installed, { id: "gone", bundled: true }] }));
    const { graph, missing } = composeGraph(bundled, engine);
    expect(graph.rows.map(({ id, url, role }) => [id, url, role])).toEqual([
      ["react", "assets/plugins/react/client.js?rev=r", "core"],
      ["app", "assets/plugins/app/client.js?rev=a", "core"],
      ["bundled-b", "assets/plugins/bundled-b/client.js?rev=2", "bundled"],
      ["third", "client/third/client.js?rev=t", "installed"],
    ]);
    expect(missing).toEqual(["gone"]);
  });

  it("一方插件坏了、等不到服务或取不到产物，都只少它一个；用户装的插件不等", async () => {
    const { page, entries } = setup({ core: 2000, bundled: 0 });
    page.scripts.set("broken", bundle("broken", `throw new Error("boom");`));
    page.scripts.set("waiting", bundle("waiting", `exports.default = { name: "waiting", inject: ["nobody"], apply() {} };`));
    page.scripts.set("third", bundle("third", `exports.default = { name: "third", inject: ["nobody"], apply() {} };`));
    const failures = await entries.sync({ rows: [
      ...graphOf("app@1").rows,
      { ...row("broken", "broken"), role: "bundled" },
      { ...row("missing", "missing"), role: "bundled" },
      { ...row("waiting", "waiting"), role: "bundled" },
      { ...row("third", "third"), role: "installed" },
    ] });
    expect(failures.map(({ id, role }) => [id, role]).sort()).toEqual([["broken", "bundled"], ["missing", "bundled"], ["waiting", "bundled"]]);
    expect([...page.probe.features[1] ?? []].sort()).toEqual(["a", "b"]);
  });
});
