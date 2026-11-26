import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Remote } from "../packages/plugin-host-api/src/index.ts";
import { findRemoteServices, generateRemote } from "../packages/plugin-sdk/src/remote.ts";

/** SDK 2.0 的 remote 产物生成（`ftai-plugin-remote`）：从插件后端的语法树找出 remote 服务与方法，参数按类型投成 schema。 */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(source: string, exports: Record<string, unknown> = { "./remote": "./lib/remote.js" }): string {
  const dir = mkdtempSync(join(tmpdir(), "ftai-remote-gen-"));
  dirs.push(dir);
  mkdirSync(join(dir, "src", "client"), { recursive: true });
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@fixture/weather", exports, ftai: { contract: "^2.0.0", host: "./lib/index.js" } }));
  writeFileSync(join(dir, "src", "index.ts"), source);
  // 界面一半里同名的类不算
  writeFileSync(join(dir, "src", "client", "index.ts"), "import { TypertRemoteService } from '@ftai/plugin-sdk/host'\nexport class Ui extends TypertRemoteService {}\n");
  return dir;
}

const WEATHER = `
import type { Context } from 'cordis'
import { Remote as R, TypertRemoteService } from '@ftai/plugin-sdk/host'
export class Weather extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'weatherService', { namespace: 'weather' })
  }
  @R
  async forecast(city: string): Promise<string> { return city }
  @R('now')
  async current(city: string, signal: AbortSignal): Promise<number> { return 1 }
  @R({ mode: 'stream' })
  async *watch(city: string): AsyncIterable<number> { yield 1 }
  helper(): void {}
}
`;

describe("findRemoteServices", () => {
  it("collects namespaces, call names and stream methods", () => {
    expect(findRemoteServices(join(fixture(WEATHER), "src"))).toEqual([{
      className: "Weather",
      namespace: "weather",
      methods: [
        { member: "forecast", name: "forecast", stream: false, params: [{ name: "city", optional: false, schema: { type: "string" } }] },
        { member: "current", name: "now", stream: false, params: [{ name: "city", optional: false, schema: { type: "string" } }] },
        { member: "watch", name: "watch", stream: true, params: [{ name: "city", optional: false, schema: { type: "string" } }] },
      ],
    }]);
  });

  it("uses the service key when no namespace is given", () => {
    const source = "import { Remote, TypertRemoteService } from '@ftai/plugin-sdk/host'\nexport class A extends TypertRemoteService {\n  constructor(ctx: never) { super(ctx, 'alpha') }\n  @Remote run(): number { return 1 }\n}\n";
    expect(findRemoteServices(join(fixture(source), "src"))[0]?.namespace).toBe("alpha");
  });

  it("reads the call name and stream mode from an options object", () => {
    const source = "import { Remote, TypertRemoteService } from '@ftai/plugin-sdk/host'\nexport class A extends TypertRemoteService {\n  constructor(ctx: never) { super(ctx, 'alpha') }\n  @Remote({ name: 'tail', mode: 'stream' }) async *follow(): AsyncIterable<number> { yield 1 }\n  @Remote({ name: 'now' }) async current(): Promise<number> { return 1 }\n}\n";
    expect(findRemoteServices(join(fixture(source), "src"))[0]?.methods.map(({ member, name, stream }) => ({ member, name, stream }))).toEqual([
      { member: "follow", name: "tail", stream: true },
      { member: "current", name: "now", stream: false },
    ]);
  });

  it("rejects options it does not support, at build time and at run time", () => {
    const source = "import { Remote, TypertRemoteService } from '@ftai/plugin-sdk/host'\nexport class A extends TypertRemoteService {\n  constructor(ctx: never) { super(ctx, 'alpha') }\n  @Remote({ name: 'page', resources: {} }) async page(): Promise<number> { return 1 }\n}\n";
    expect(() => findRemoteServices(join(fixture(source), "src"))).toThrow("不支持 resources");
    expect(() => Remote({ name: "page", resources: {} } as never)).toThrow("does not support option(s) resources");
    expect(() => Remote({ mode: "batch" } as never)).toThrow("mode must be 'stream'");
  });

  it("rejects namespaces that are not literals", () => {
    const source = "import { TypertRemoteService } from '@ftai/plugin-sdk/host'\nconst KEY = 'x'\nexport class A extends TypertRemoteService {\n  constructor(ctx: never) { super(ctx, KEY) }\n}\n";
    expect(() => findRemoteServices(join(fixture(source), "src"))).toThrow("super() 的服务名要写成字符串字面量");
  });
});

const TYPED = `
import { Remote, TypertRemoteService } from '@ftai/plugin-sdk/host'
type Json = string | number | boolean | null | Json[] | { [key: string]: Json }
interface Query { interval: 'day' | 'week'; limit?: number; note: string | null; tags: string[]; read(): void }
type Shape = { kind: 'a'; a: string } | { kind: 'b'; b: number }
export class Typed extends TypertRemoteService {
  constructor(ctx: never) { super(ctx, 'typed') }
  @Remote
  async run(query: Query, cursor: string | null, mode?: 'fast' | 'slow', signal?: AbortSignal): Promise<void> {}
  @Remote
  async loose(value: Json, shape: Shape, flag: boolean, mixed: string | number, at: Date): Promise<void> {}
  @Remote
  async rest(...values: string[]): Promise<void> {}
}
`;

describe("参数的 schema", () => {
  it("projects parameter types into the subset the host checks, dropping the signal", () => {
    const [service] = findRemoteServices(join(fixture(TYPED), "src"));
    const [run, loose, rest] = service!.methods;
    expect(run!.params).toEqual([
      {
        name: "query",
        optional: false,
        schema: {
          type: "object",
          properties: {
            interval: { type: "string", enum: ["day", "week"] },
            limit: { type: "number" },
            note: { oneOf: [{ type: "null" }, { type: "string" }] },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["interval", "note", "tags"],
        },
      },
      { name: "cursor", optional: false, schema: { oneOf: [{ type: "null" }, { type: "string" }] } },
      { name: "mode", optional: true, schema: { type: "string", enum: ["fast", "slow"] } },
    ]);
    // 递归的类型在回到自己时放宽；两种对象的联合只要求是对象，免得两支都匹配时误拦
    expect(loose!.params!.map((param) => param.schema)).toEqual([
      { oneOf: [{ type: "null" }, { type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: {} }, { type: "object", properties: {} }] },
      { type: "object" },
      { type: "boolean" },
      { oneOf: [{ type: "string" }, { type: "number" }] },
      { type: "object", properties: {} },
    ]);
    // 剩余参数不核对
    expect(rest!.params).toBeUndefined();
  });
});

describe("generateRemote", () => {
  it("writes the descriptor and the client types", () => {
    const dir = fixture(WEATHER);
    expect(generateRemote(dir)).toBe("@fixture/weather");
    const module = readFileSync(join(dir, "lib", "remote.js"), "utf8");
    expect(module).toContain('"namespace": "weather"');
    // 运行时的描述带参数的 schema，插件进程挂载时交给宿主
    expect(module).toContain('"params": [');
    const types = readFileSync(join(dir, "lib", "remote.d.ts"), "utf8");
    // 按 ftai.host 引用插件后端，不经包的 `.` 导出
    expect(types).toContain("import type { Weather } from './index.js'");
    expect(types).toContain("'weather': { forecast: Call<Weather['forecast']>; now: Call<Weather['current']>; watch: Stream<Weather['watch']> }");
  });

  it("requires the ./remote export and at least one remote method", () => {
    expect(() => generateRemote(fixture(WEATHER, {}))).toThrow('没有声明 "./remote" 导出');
    expect(() => generateRemote(fixture("export const x = 1\n"))).toThrow("没有 remote 方法");
  });
});
