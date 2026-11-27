import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { pluginRuntime } from "../scripts/lib/plugin-runtime.mjs";

/**
 * `@ftai/plugin-sdk-internal` 是应用给一方插件的内部接口（用户身份、账号操作、会改变应用状态的操作），不属于插件契约。
 * pnpm 不限制谁能依赖 workspace 里的包，所以这里核对：依赖它的只能是 Rust 宿主的 TS 插件运行时（docs/architecture.md），
 * 以及随运行时分发、由 Rust 宿主组合的一方插件与应用自己（运行时的依赖）。
 * 运行时带着宿主一半内部接口（`./host`）的那一份，插件的引用解析到这里。
 * SDK 模板是第三方照着写的样板、会被原样复制出去，用了它第三方生成的插件就构建不过。
 */
const INTERNAL = "@ftai/plugin-sdk-internal";

interface Manifest {
  name?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
}

/** 插件运行时所在的 workspace 根目录：下游发行版换了运行时（scripts/lib/plugin-runtime.mjs）时查的是它的全部包。 */
function workspaceRoot(dir: string): string {
  while (!existsSync(join(dir, "pnpm-workspace.yaml"))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error("插件运行时不在 pnpm workspace 里");
    dir = parent;
  }
  return dir;
}

const RUNTIME = pluginRuntime();
const ROOT = workspaceRoot(RUNTIME.dir);

/** pnpm-workspace.yaml 的 `packages` 列表展开成包目录：条目只有「目录」与「目录/*」两种写法。 */
function workspaceDirs(): string[] {
  const yaml = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8");
  const block = /^packages:\n((?:[ \t]+.*\n|\n)*)/m.exec(yaml)?.[1] ?? "";
  const patterns = [...block.matchAll(/^\s+-\s+"([^"]+)"/gm)].map((match) => match[1]!);
  return patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [join(ROOT, pattern)];
    const parent = join(ROOT, pattern.slice(0, -2));
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(parent, entry.name));
  }).filter((dir) => existsSync(join(dir, "package.json")));
}

describe("@ftai/plugin-sdk-internal", () => {
  const manifests = workspaceDirs().map(readManifest);
  const shipped = new Set(Object.keys(readManifest(RUNTIME.dir).dependencies ?? {}));

  it("是私有包：pnpm 拒绝发布", () => {
    expect(manifests.find((manifest) => manifest.name === INTERNAL)?.private).toBe(true);
  });

  it("只有随插件运行时分发的一方插件依赖它", () => {
    const dependents = manifests
      .filter((manifest) => [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies]
        .some((deps) => deps?.[INTERNAL] !== undefined))
      .map((manifest) => manifest.name ?? "");
    // 这两条只为拦住「扫描写错、漏扫」：模板必须在扫描范围里；具体有哪些依赖者由一方插件按需声明
    expect(manifests.map((manifest) => manifest.name)).toContain("@ftai-example/hello-plugin");
    expect(dependents.length).toBeGreaterThan(0);
    expect(dependents.filter((name) => !shipped.has(name) && name !== RUNTIME.name)).toEqual([]);
  });
});
