import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { HOST_POINTS, HOST_SERVICES } from "../packages/plugin-host-api/src/generated.ts";
import { PORTING_TABLE } from "../packages/plugin-host-api/src/porting.ts";
import { INTERNAL_HOST_POINTS, INTERNAL_HOST_SERVICES } from "../packages/plugin-sdk-internal/src/host/generated.ts";

/**
 * 对照表（`@ftai/plugin-host-api/porting`）的覆盖面与 SDK 一致（docs/rust-host/porting-guide.md「对照表」）：
 * - 0.12 宿主的 255 项核心接口各有一行（fixtures/dsh-core-surface.json），状态与补齐的阶段一致；
 * - 0.12 契约承诺的 17 项服务各有一行，0.12 的全部 128 个服务名（fixtures/dsh-services.json）也各有一行，dsh 0.1.0-rc.7 到
 *   0.2.2-rc.1 各版本另有的服务名（fixtures/dsh-services-versions.json）同样；
 * - 仓库里还按 0.12 写法写的 TS 插件与 0.12 写法的基准插件，用到的 0.12 导出、服务、成员与扩展点都有一行
 *   （直接扫描源码）；不在仓库里的源码（历史插件迁移前的写法、0.12 的模板、迁到 2.0 之前的一方插件）记在 fixtures/porting-inventory.json；
 * - 形状有变的服务，用到的每个成员都单独有一行（改法要具体到成员）；
 * - 写着 SDK 对应的行，SDK（含只给一方插件的内部 SDK）里真有这个导出、服务或扩展点。
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 0.12 插件契约的「可以依赖的服务」，契约已冻结。 */
const LEGACY_CONTRACT_SERVICES = [
  "tools", "llm", "agents", "systemPrompt", "commands", "skills", "sessions", "sessionProjections", "fs", "shell", "web",
  "jobs", "approval", "userQuestions", "storageDomain", "credentials", "typert",
];

/**
 * 还按 0.12 写法写、要迁到 TS 插件通道的插件后端，与 0.12 写法的基准插件。迁完的插件从这里移走，迁移前的用法冻结进
 * fixtures/porting-inventory.json：迁过来的源码用的是 SDK 2.0 的名字，再按 0.12 写法扫描就不对了。
 */
const LEGACY_SOURCES = [
  "packages/plugin-runtime/conformance/legacy",
];

/**
 * 只在插件进程里实现的服务与事件：不在宿主的扩展点表里。两个凭据事件按插件派发，由插件进程从宿主只给这个插件的
 * `credentials.updates` 流发出（packages/plugin-runtime/src/credentials.ts），不走扩展点表的广播。
 */
const RUNTIME_SERVICES = ["storage", "storageDomain", "settings", "subprocess", "invocation", "cmdlineArgs", "appExit", "appReady", "webServer", "connection", "sessionQuery", "sessionProjectionCache"];
const RUNTIME_POINTS = new Set(["domain/changed", "settings/document-updated", "exit", "webserver/index-inject", "connection/request", "credentials/reference-updated", "credentials/record-updated"]);
/** 插件进程的依赖：插件自己没装时由它补上的 0.12 包在这里。 */
const RUNTIME_DEPENDENCIES: Record<string, string> = JSON.parse(readFileSync(join(ROOT, "packages/plugin-runtime/package.json"), "utf8")).dependencies;

/** cordis 自带的成员：用到它们的成员不必逐个列出。 */
const CORDIS_MEMBERS = new Set(["effect", "on", "inject", "get", "waterfall", "logger", "plugin", "provide"]);

interface Inventory {
  exports: Set<string>;
  services: Set<string>;
  points: Set<string>;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === "client" || entry === "node_modules" || entry === "lib" ? [] : sourceFiles(path);
    return entry.endsWith(".ts") && !entry.endsWith(".d.ts") ? [path] : [];
  });
}

/** 扫描插件后端的源码：0.12 包的导出、`ctx` 上的服务与成员（含经 `ctx.get()` 取到再调用的）、监听与发起的扩展点。 */
function scan(dirs: readonly string[]): Inventory {
  const inventory: Inventory = { exports: new Set(), services: new Set(), points: new Set() };
  const files = dirs.flatMap((dir) => sourceFiles(join(ROOT, dir)));
  const texts = files.map((file) => readFileSync(file, "utf8"));
  // 插件自己提供的服务（`super(ctx, '<服务名>')`）不在对照表里
  const own = new Set(texts.flatMap((text) => [...text.matchAll(/super\(ctx, '(\w+)'/g)].map((match) => match[1]!)));
  const service = (name: string, member?: string): void => {
    if (own.has(name) || name === "remote") return;
    inventory.services.add(`ctx.${name}`);
    if (member !== undefined && !CORDIS_MEMBERS.has(name)) inventory.services.add(`ctx.${name}.${member}`);
  };
  for (const text of texts) {
    for (const match of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'(@deepseek-ai\/[^']+)'/g)) {
      for (const raw of match[1]!.split(",")) {
        const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
        if (name !== "") inventory.exports.add(`${match[2]!}#${name}`);
      }
    }
    for (const match of text.matchAll(/import\s+\w+\s+from\s+'(@deepseek-ai\/[^']+)'/g)) inventory.exports.add(`${match[1]!}#default`);
    for (const match of text.matchAll(/\bctx\.(\w+)(?:\??\.(\w+))?/g)) service(match[1]!, match[2]);
    for (const match of text.matchAll(/ctx\.get\('(\w+)'\)(?:\??\.(\w+))?/g)) service(match[1]!, match[2]);
    for (const match of text.matchAll(/(\w+) = (?:this\.)?ctx\.get\('(\w+)'\)/g)) {
      for (const use of text.matchAll(new RegExp(`\\b${match[1]!}\\??\\.(\\w+)\\(`, "g"))) service(match[2]!, use[1]);
    }
    for (const match of text.matchAll(/\.(?:on|waterfall)\('([\w-]+\/[\w-]+)'/g)) inventory.points.add(match[1]!);
  }
  return inventory;
}

/** 不在仓库里的源码的清单。 */
function fixture(): Inventory {
  const data = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/porting-inventory.json"), "utf8")) as Record<string, string[]>;
  return { exports: new Set(data.exports), services: new Set(data.services), points: new Set(data.points) };
}

interface SurfaceItem {
  pkg: string;
  kind: "service" | "service-member" | "event" | "member" | "config";
  name: string;
  phase: 1 | 2 | 3 | 4;
}

/** 0.12 宿主的核心接口。 */
const SURFACE = (JSON.parse(readFileSync(join(ROOT, "tests/fixtures/dsh-core-surface.json"), "utf8")) as { items: SurfaceItem[] }).items;

/** 0.12 的全部服务名，宿主一侧与只在界面一侧的（fixtures/dsh-services.json）。 */
const LEGACY_SERVICES = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/dsh-services.json"), "utf8")) as { host: Record<string, string>; client: Record<string, string> };

/** 对照表也覆盖的其他 dsh 版本里另有的服务名（fixtures/dsh-services-versions.json，按版本比对得出）。 */
const VERSIONED_SERVICES = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/dsh-services-versions.json"), "utf8")) as { host: Record<string, string>; client: Record<string, string> };

/** 对照表一行的名字（规则见 `PortingEntry.legacy`）：类型上的成员带包名，其余就是清单里的名字。 */
function legacyOf(item: SurfaceItem): string {
  return item.kind === "member" ? `@deepseek-ai/${item.pkg}#${item.name}` : item.name;
}

/**
 * phase 3 里 SDK 已经有一部分的行：能用，所以不标尚未提供，缺的部分写在说明里。其余的要么做完了（`same`、`changed`），要么是 `pending`。
 * 这张单只减不增：补齐一项就移走它，避免把没做的写成有。
 */
const PARTLY_AVAILABLE = new Set(["插件包 package.json 清单字段"]);

/** phase 2 里决定不提供的：0.12 内部的绑定，插件用不到。 */
const REMOVED_IN_PHASE_2 = ["ctx.llm.typertRemote"];

/** phase 1 决定不做同形的，以及要覆盖其他插件、因而不允许的声明式 agent。 */
const REMOVED_IN_PHASE_1 = ["ctx.agents.setFactory", "ctx.agents.register", "ctx.agents.enter", "ctx.agents.announce", "ctx.agentLoop", "ctx.fs.sandboxMode", "ctx.configuredAgentIdentities", "agent-loop/config-start-failed"];

/** `@ftai/plugin-host-api` 入口导出的名字（含类型），即 `@ftai/plugin-sdk/host` 的导出。 */
function hostExports(): Set<string> {
  const entry = join(ROOT, "packages/plugin-host-api/src/index.ts");
  const program = ts.createProgram([entry], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    allowImportingTsExtensions: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(program.getSourceFile(entry)!);
  return new Set(checker.getExportsOfModule(module!).map((symbol) => symbol.name));
}

const rows = new Map(PORTING_TABLE.map((entry) => [entry.legacy, entry]));

describe("对照表", () => {
  it("每一行的 0.12 一侧不重复", () => {
    expect(rows.size).toBe(PORTING_TABLE.length);
  });

  it("覆盖 0.12 的 255 项核心接口", () => {
    expect(SURFACE).toHaveLength(255);
    expect(SURFACE.filter((item) => !rows.has(legacyOf(item))).map(legacyOf)).toEqual([]);
  });

  it("phase 1 的行写明 SDK 怎么用；决定不做的写替代", () => {
    const phase1 = SURFACE.filter((item) => item.phase === 1).map(legacyOf);
    expect(phase1).toHaveLength(73);
    for (const legacy of REMOVED_IN_PHASE_1) expect(rows.get(legacy)?.status, legacy).toBe("removed");
    const open = phase1.filter((legacy) => !REMOVED_IN_PHASE_1.includes(legacy) && rows.get(legacy)?.status !== "same" && rows.get(legacy)?.status !== "changed");
    expect(open).toEqual([]);
    expect(rows.get("ctx.agents.setFactory")?.note).toContain("ctx.llm.stream");
  });

  it("phase 2 的行都写明 SDK 怎么用", () => {
    const phase2 = SURFACE.filter((item) => item.phase === 2).map(legacyOf);
    expect(phase2).toHaveLength(119);
    for (const legacy of REMOVED_IN_PHASE_2) expect(rows.get(legacy)?.status, legacy).toBe("removed");
    const open = phase2.filter((legacy) => !REMOVED_IN_PHASE_2.includes(legacy) && rows.get(legacy)?.status !== "same" && rows.get(legacy)?.status !== "changed");
    expect(open).toEqual([]);
    expect(phase2.filter((legacy) => /阶段 ?\d/.test(rows.get(legacy)?.note ?? ""))).toEqual([]);
  });

  it("phase 3 未完成的行以「尚未提供：」开头；SDK 已有一部分的只在 PARTLY_AVAILABLE 里", () => {
    const problems = SURFACE.filter((item) => item.phase === 3).flatMap((item) => {
      const legacy = legacyOf(item);
      const row = rows.get(legacy);
      if (PARTLY_AVAILABLE.has(legacy)) return row?.status === "changed" || row?.status === "same" ? [] : [`${legacy}: 已不是部分可用，从单里移走`];
      if (row === undefined) return [`${legacy}: 缺这一行`];
      // 做完的行写明 SDK 怎么用，不再写「尚未提供」
      if (row.status === "changed" || row.status === "same") return row.sdk !== undefined && !/尚未提供/.test(row.note ?? "") ? [] : [`${legacy}: 做完的行要写 SDK 对应，说明里不再写「尚未提供」`];
      if (row.status !== "pending") return /^尚未提供/.test(row.note ?? "") ? [`${legacy}: 做完了，说明里不再写「尚未提供」`] : [];
      return /^尚未提供：.+/.test(row.note ?? "") ? [] : [`${legacy}: 说明要以「尚未提供：」开头`];
    });
    expect(problems).toEqual([]);
  });

  it("phase 4 的行是尚未提供的脚本运行时", () => {
    const phase4 = SURFACE.filter((item) => item.phase === 4).map(legacyOf);
    expect(phase4).toHaveLength(11);
    expect(phase4.filter((legacy) => rows.get(legacy)?.status !== "pending" || !/^尚未提供：脚本运行时/.test(rows.get(legacy)?.note ?? ""))).toEqual([]);
  });

  it("说明里不再用「线 A」「第 N 批」这种旧说法", () => {
    expect(PORTING_TABLE.filter((entry) => /线 ?[A-D]\b|第 ?\d+ ?批/.test(entry.note ?? "")).map((entry) => entry.legacy)).toEqual([]);
  });

  it("标了 awaited 与 brand 的行有 SDK 对应，codemod 才改得到位", () => {
    expect(PORTING_TABLE.filter((entry) => (entry.awaited !== undefined || entry.brand === true) && entry.sdk === undefined).map((entry) => entry.legacy)).toEqual([]);
  });

  it("0.12 的每个服务名都有一行：插件依赖 SDK 没有的服务时加载就失败，而不是一直等它", () => {
    const names = [...Object.keys(LEGACY_SERVICES.host), ...Object.keys(LEGACY_SERVICES.client)];
    expect(names).toHaveLength(128);
    expect(names.filter((name) => !rows.has(`ctx.${name}`) && !RUNTIME_SERVICES.includes(name))).toEqual([]);
  });

  it("dsh 0.1.0-rc.7 到 0.2.2-rc.1 各版本另有的服务名也都有一行", () => {
    const names = [...Object.keys(VERSIONED_SERVICES.host), ...Object.keys(VERSIONED_SERVICES.client)];
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !rows.has(`ctx.${name}`) && !RUNTIME_SERVICES.includes(name))).toEqual([]);
  });

  it("覆盖 0.12 契约的 17 项服务", () => {
    expect(LEGACY_CONTRACT_SERVICES.filter((name) => !rows.has(`ctx.${name}`))).toEqual([]);
  });

  it("覆盖现有插件用到的全部 0.12 导出、服务、成员与扩展点", () => {
    const live = scan(LEGACY_SOURCES);
    const frozen = fixture();
    // 扫描本身失灵时（如源码挪了位置）别悄悄通过
    expect(live.exports.size).toBeGreaterThan(0);
    for (const kind of ["exports", "services", "points"] as const) {
      const used = new Set([...live[kind], ...frozen[kind]]);
      expect([...used].filter((name) => !rows.has(name)), kind).toEqual([]);
    }
  });

  it("形状有变的服务，用到的成员各有一行", () => {
    const used = new Set([...scan(LEGACY_SOURCES).services, ...fixture().services]);
    const missing = [...used].filter((name) => {
      const [, service, member] = name.split(".");
      return member !== undefined && rows.get(`ctx.${service!}`)?.status === "changed" && !rows.has(name);
    });
    expect(missing).toEqual([]);
  });

  it("写着 SDK 对应的行，SDK 里有这个导出、服务或扩展点", () => {
    const exports = hostExports();
    const services = new Set([...Object.keys(HOST_SERVICES), ...Object.keys(INTERNAL_HOST_SERVICES), "tools", "systemPrompt", "sessionProjections", "agents", ...RUNTIME_SERVICES, ...CORDIS_MEMBERS]);
    const problems = PORTING_TABLE.flatMap((entry) => {
      const sdk = entry.sdk;
      if (sdk === undefined) return entry.status === "same" ? [`${entry.legacy}: 同名同形的行要写 SDK 对应`] : [];
      if (sdk.startsWith("@ftai/plugin-sdk/host#")) return exports.has(sdk.split("#")[1]!) ? [] : [`${entry.legacy}: SDK 没有导出 ${sdk}`];
      if (sdk.startsWith("ctx.")) return services.has(sdk.slice(4)) ? [] : [`${entry.legacy}: SDK 没有服务 ${sdk}`];
      if (sdk.startsWith("cordis#")) return [];
      // 插件进程自带、import 不用改的 0.12 包（runner.ts 的 FALLBACK_MODULES）：要是运行时的依赖
      if (sdk.startsWith("@deepseek-ai/")) return Object.hasOwn(RUNTIME_DEPENDENCIES, sdk.split("#")[0]!) ? [] : [`${entry.legacy}: 插件进程不带 ${sdk}`];
      return Object.hasOwn(HOST_POINTS, sdk) || Object.hasOwn(INTERNAL_HOST_POINTS, sdk) || RUNTIME_POINTS.has(sdk) ? [] : [`${entry.legacy}: 没有扩展点 ${sdk}`];
    });
    expect(problems).toEqual([]);
  });

  it("宿主已经提供的服务不再标为尚未提供（扩展点表加了服务后，对照表随之更新）", () => {
    const provided = new Set([...Object.keys(HOST_SERVICES), ...Object.keys(INTERNAL_HOST_SERVICES), "tools", "systemPrompt", "sessionProjections", "agents", ...RUNTIME_SERVICES]);
    const stale = PORTING_TABLE.filter((entry) => (entry.status === "pending" || entry.status === "removed")
      && /^ctx\.\w+$/.test(entry.legacy) && provided.has(entry.legacy.slice(4)));
    expect(stale.map((entry) => entry.legacy)).toEqual([]);
  });

  it("不再提供与宿主尚未提供的行写明替代或由谁提供", () => {
    expect(PORTING_TABLE.filter((entry) => entry.status !== "same" && (entry.note ?? "") === "").map((entry) => entry.legacy)).toEqual([]);
  });
});
