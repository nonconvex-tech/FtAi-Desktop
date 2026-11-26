import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPlugin } from "../packages/plugin-sdk/src/create.ts";

/** 契约版本就是 SDK 的版本。 */
const SDK_VERSION = (JSON.parse(readFileSync(new URL("../packages/plugin-sdk/package.json", import.meta.url), "utf8")) as { version: string }).version;

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ftai-create-plugin-"));
  roots.push(root);
  return root;
}

function readAll(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(path.slice(dir.length + 1), readFileSync(path, "utf8"));
  }
  return files;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 模板的插件前端声明：构建预设的产物，使用共享 React 与正式应用入口。 */
const TEMPLATE_CLIENT = { entry: "./lib/client.js", external: ["@ftai/client-app", "@ftai/client-react"] };
describe("createPlugin", () => {
  it("换掉模板的包名、插件 id、工具名前缀与服务名，不带构建产物与依赖目录", () => {
    const target = join(tempRoot(), "weather");
    const created = createPlugin({ targetDir: target, packageName: "@acme/weather-card" });

    expect(created.id).toBe("weather-card");
    const files = readAll(target);
    expect([...files.keys()].some((file) => file.startsWith("lib/") || file.startsWith("node_modules/"))).toBe(false);
    for (const [file, text] of files) {
      expect(text, file).not.toMatch(/hello-plugin|hello_plugin|helloplugin|@ftai-example/i);
    }
    expect(files.get("src/client/index.ts")).toContain("id: 'weather-card'");
    expect(files.get("src/index.ts")).toContain("name: 'weather_card_greet'");
    expect(files.get("src/index.ts")).toContain("const CARD_LANG = 'weather-card-card'");
    expect(files.get("src/client/index.ts")).toContain("lang: 'weather-card-card'");
    expect(files.get("src/index.ts")).toContain("export class WeatherCard extends TypertRemoteService");
    expect(files.get("src/index.ts")).toContain("super(ctx, 'weatherCard')");
    expect(files.get("src/client/index.ts")).toContain("ctx.inject(['remote.weatherCard'], remoteCtx =>");

    const manifest = JSON.parse(files.get("package.json") ?? "") as Record<string, unknown> & {
      devDependencies: Record<string, string>;
    };
    expect(manifest.name).toBe("@acme/weather-card");
    expect(manifest.private).toBeUndefined();
    expect(manifest.ftai).toEqual({ contract: `^${SDK_VERSION}`, host: "./lib/index.js", capabilities: [], client: TEMPLATE_CLIENT });
    expect(manifest.devDependencies["@ftai/plugin-sdk"]).toBe(`^${SDK_VERSION}`);
  });

  it("可以指定插件 id 与 SDK 版本范围", () => {
    const target = join(tempRoot(), "plugin");
    createPlugin({ targetDir: target, packageName: "weather", id: "forecast", sdkVersion: "1.2.3" });

    expect(readFileSync(join(target, "src/client/index.ts"), "utf8")).toContain("id: 'forecast'");
    const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as {
      name: string;
      ftai: unknown;
      devDependencies: Record<string, string>;
    };
    expect(manifest.name).toBe("weather");
    expect(manifest.devDependencies["@ftai/plugin-sdk"]).toBe("1.2.3");
    // 要求的契约版本跟随这份 SDK，与 --sdk 指向哪份无关
    expect(manifest.ftai).toEqual({ contract: `^${SDK_VERSION}`, host: "./lib/index.js", capabilities: [], client: TEMPLATE_CLIENT });
  });

  it("包名、插件 id 不合法或目标目录非空时拒绝，不写文件", () => {
    const root = tempRoot();
    expect(() => createPlugin({ targetDir: join(root, "a"), packageName: "Bad" })).toThrow("包名不合法");
    expect(() => createPlugin({ targetDir: join(root, "b"), packageName: "@acme/x", id: "x_y" })).toThrow("插件 id 不合法");
    expect(() => createPlugin({ targetDir: join(root, "c"), packageName: "@acme/9lives" })).toThrow("插件 id 不合法");

    const occupied = join(root, "occupied");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "keep.txt"), "");
    expect(() => createPlugin({ targetDir: occupied, packageName: "@acme/x" })).toThrow("目标目录不为空");
    expect(readdirSync(root).sort()).toEqual(["occupied"]);
    expect(readdirSync(occupied)).toEqual(["keep.txt"]);
  });
  it("默认与显式 React 都生成同一双半模板，Vue 目标明确拒绝且不写文件", () => {
    const root = tempRoot();
    const a = join(root, "default"), b = join(root, "react");
    createPlugin({ targetDir: a, packageName: "sample" });
    createPlugin({ targetDir: b, packageName: "sample", framework: "react" });
    expect(readAll(a)).toEqual(readAll(b));
    const manifest = JSON.parse(readFileSync(join(a, "package.json"), "utf8"));
    expect(manifest.scripts.build).toContain("ftai-plugin-remote");
    expect(manifest.scripts.build).not.toContain("vue-tsc");
    expect([...readAll(a).keys()].some(file => file.endsWith('.vue'))).toBe(false);
    expect(readFileSync(join(a, "src/client/Views.tsx"), "utf8")).toContain("SettingsPage");
    expect(() => createPlugin({ targetDir: join(root, "vue"), packageName: "sample", framework: "vue" })).toThrow("Vue 模板已退役");
    expect(readdirSync(root).sort()).toEqual(["default", "react"]);
  });

});
