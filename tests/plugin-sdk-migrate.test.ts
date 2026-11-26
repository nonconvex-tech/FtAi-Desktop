import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  detectCapabilities,
  migrateClientSource,
  migrateHostSource,
  migrateManifest,
  migratePlugin,
} from "../packages/plugin-sdk/src/migrate.ts";

/** `ftai-migrate-plugin`：按对照表改写确定的部分，其余插 TODO（docs/rust-host/porting-guide.md）。 */
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
/** 去掉文件头的说明注释：两份一致性测试插件的说明不同。 */
const body = (text: string): string => text.replace(/^\/\*\*[\s\S]*?\*\/\n/, "");
const lines = (...parts: string[]): string => [...parts, ""].join("\n");
/** 改写后的源码（不带 import 行）；顺带确认语法没有写坏、再跑一遍不变。 */
function migrated(source: string): string {
  const once = migrateHostSource(source);
  expect(ts.transpileModule(once.text, { reportDiagnostics: true }).diagnostics).toEqual([]);
  expect(migrateHostSource(once.text).text).toBe(once.text);
  return once.text.split("\n").filter((line) => !line.startsWith("import ")).join("\n");
}
/** 去掉 TODO 行，只看改写后的代码（TODO 的说明里也写着 await）。 */
const code = (text: string): string => text.split("\n").filter((line) => !line.trimStart().startsWith("// TODO(ftai-sdk-2):")).join("\n");

describe("migrateHostSource", () => {
  it("迁 R0 的 0.12 基准插件：不用手改，结果就是迁过来的版本", () => {
    const { text, todos } = migrateHostSource(read("../packages/plugin-runtime/conformance/legacy/index.ts"));
    // 唯一的 TODO 是 tools/pre-execute 的提醒（allow 放不宽审批）：这个插件只 deny、其余交给后面，不用改
    expect(todos).toBe(1);
    expect(text).toContain("TODO(ftai-sdk-2): `tools/pre-execute`");
    expect(body(code(text))).toBe(body(read("../packages/plugin-runtime/conformance/next/index.ts")));
  });

  it("schemastery 的 import 原样留着、不插 TODO：插件进程自带这个包", () => {
    const source = "import z from '@deepseek-ai/schemastery'\nexport const Config = z.object({ a: z.string().default('x') })\n";
    expect(migrateHostSource(source)).toEqual({ text: source, todos: 0 });
  });

  it("跑两遍结果不变", () => {
    const once = migrateHostSource(read("../packages/plugin-runtime/conformance/legacy/index.ts"));
    const twice = migrateHostSource(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.todos).toBe(0);
  });

  it("宿主尚未提供或不再提供的导出与服务留在原处，上方写明由谁提供或改法", () => {
    const source = [
      "import type { Context } from '@deepseek-ai/cordis'",
      "import { writableRoots, type SandboxMode } from '@deepseek-ai/dsh-sandbox'",
      "import { defineTool, type ToolExecution } from '@deepseek-ai/dsh-tools'",
      "",
      "export function apply(ctx: Context): void {",
      "  void ctx.ftaiAccount.ftaiConnection",
      "  void ctx.get('agentTeams')",
      "}",
      "",
    ].join("\n");
    const { text } = migrateHostSource(source);
    expect(text).toContain("import type { Context } from 'cordis'");
    expect(text).toContain("import { writableRoots } from '@deepseek-ai/dsh-sandbox'");
    expect(text).toContain("import { defineTool, type SandboxMode, type ToolExecution } from '@ftai/plugin-sdk/host'");
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-sandbox#writableRoots` 不再提供：插件不自己围沙箱/);
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-tools#ToolExecution` 形状有变/);
    expect(text).toMatch(/ {2}\/\/ TODO\(ftai-sdk-2\): `ctx\.ftaiAccount\.ftaiConnection` 不再提供/);
    expect(text).toMatch(/ {2}\/\/ TODO\(ftai-sdk-2\): `ctx\.agentTeams` 宿主尚未提供：没有排期/);
  });

  it("去掉只为类型扩充的 import、把扩充换到 SDK 之后，补上对 SDK 的引用，否则 `ctx.<服务>` 与扩充都没有类型", () => {
    const removed = migrateHostSource(lines(
      "import type { Context } from '@deepseek-ai/cordis'",
      "import type {} from '@deepseek-ai/dsh-system-prompt'",
      "export function apply(ctx: Context) { ctx.logger.info('x') }",
    ));
    expect(removed.text).toContain("import type {} from '@ftai/plugin-sdk/host'");
    expect(removed.text).not.toContain("dsh-system-prompt");
    const augmented = migrateHostSource(lines(
      "declare module '@deepseek-ai/dsh-session-projection/types' {",
      "  interface SessionProjectionMap { stats: number }",
      "}",
      "export {}",
    ));
    expect(augmented.text).toContain("declare module '@ftai/plugin-sdk/host'");
    expect(augmented.text).toContain("import type {} from '@ftai/plugin-sdk/host'");
    // 跑第二遍不再改
    expect(migrateHostSource(augmented.text).text).toBe(augmented.text);
  });

  it("SDK 有的类型移过去，名字不同的连引用一起改；品牌的数字去掉包装", () => {
    const { text } = migrateHostSource(lines(
      "import type { Session } from '@deepseek-ai/dsh-session'",
      "import { SessionSeq } from '@deepseek-ai/dsh-session'",
      "import type { FsObservation } from '@deepseek-ai/dsh-fs'",
      "export function read(session: Session, observed: FsObservation) { return [SessionSeq(1), session, observed] }",
    ));
    expect(text).toContain("SessionHandle");
    expect(text).toContain("FsObservation");
    expect(text).not.toContain("SessionSeq(1)");
    expect(text).not.toContain("@deepseek-ai/dsh-fs");
    expect(text).not.toMatch(/`@deepseek-ai\/dsh-session#Session` 对照表里没有/);
  });

  it("函数改成 async 之后，语句形式与条件里的调用也插 TODO，等着的不插", () => {
    const { text } = migrateHostSource(lines(
      "import type { Agent } from '@deepseek-ai/dsh-agent'",
      "async function run(agent: Agent) { check(agent); if (check(agent)) stop(); await check(agent); return check(agent) }",
      "function check(agent: Agent) { return agent.status === 'idle' }",
    ));
    expect(text).toContain("async function check");
    expect(text.split("\n").filter((line) => line.includes("`check` 改成了 async")).length).toBeGreaterThanOrEqual(2);
    expect(migrateHostSource(text).text).toBe(text);
  });

  it("继承 SDK 里变成接口的类时插 TODO", () => {
    const { text } = migrateHostSource(lines(
      "import { LlmAdapter } from '@deepseek-ai/dsh-llm'",
      "export class Mine extends LlmAdapter {}",
    ));
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-llm#LlmAdapter`[^\n]*\n\s*export class Mine/);
  });

  it("到不了宿主的 `emit`、换行写的 `waterfall`、写非 `plugin:*` 的 `append` 都插 TODO", () => {
    const { text } = migrateHostSource(lines(
      "export async function run(ctx, target, exec, session) {",
      "  ctx.emit('fs/observed', target, { kind: 'absent' }, exec)",
      "  await ctx.waterfall(",
      "    'fs/write-intent',",
      "    target,",
      "  )",
      "  await session.append('todo/write', {})",
      "  await session.append('plugin:todo/write', {})",
      "}",
    ));
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `fs\/observed`/);
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `fs\/write-intent`/);
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-session#Session\.append`/g)).toHaveLength(1);
  });

  it("对照表里没有的导出也插 TODO，不留什么也没说的 import；只为类型扩充的 import 一律去掉", () => {
    const { text } = migrateHostSource(lines(
      "import type {} from '@deepseek-ai/cordis-plugin-loader'",
      "import type {} from '@deepseek-ai/dsh-cmdline'",
      "import { somethingNew } from '@deepseek-ai/dsh-agent/internal'",
      "export const value = somethingNew",
    ));
    expect(text).not.toContain("cordis-plugin-loader");
    expect(text).not.toContain("dsh-cmdline");
    expect(text).toContain("import { somethingNew } from '@deepseek-ai/dsh-agent/internal'");
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#somethingNew` 对照表里没有/);
  });

  it("凭据：函数与类型移到 SDK，ctx.credentials 的用法不插 TODO", () => {
    const { text, todos } = migrateHostSource(lines(
      "import { credentialKey, credentialRef, type CredentialRecord } from '@deepseek-ai/dsh-credentials'",
      "import type { CredentialProvider } from '@deepseek-ai/dsh-credentials/types'",
      "export async function token(ctx, provider: CredentialProvider) {",
      "  const resolved = await ctx.credentials.resolve(credentialRef('OPENAI_API_KEY'))",
      "  return ctx.credentials.modifyRecord(credentialKey('my-plugin', 'oauth'), async (current: CredentialRecord | undefined) => current)",
      "}",
    ));
    expect(text).toContain("import { credentialKey, type CredentialProvider, type CredentialRecord, credentialRef } from '@ftai/plugin-sdk/host'");
    expect(text).not.toContain("@deepseek-ai/dsh-credentials");
    expect(todos).toBe(0);
  });

  it("外部驱动常用的导出：类型移到 SDK，品牌类型去掉包装，做不到的写明替代", () => {
    const { text } = migrateHostSource(lines(
      "import { installModelSelection } from '@deepseek-ai/dsh-agent'",
      "import { ReasoningEffortId, type TokenUsage } from '@deepseek-ai/dsh-llm'",
      "import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'",
      "export const effort = (raw: string, usage: TokenUsage, end: SessionEvent<'turn/end'>, reason: TurnEndReason) => ReasoningEffortId(raw)",
      "export const pick = (ctx) => installModelSelection(ctx, { current: undefined, assembled: undefined })",
    ));
    expect(text).toContain("import type { SessionEvent, TokenUsage, TurnEndReason } from '@ftai/plugin-sdk/host'");
    expect(text).toContain("=> raw\n");
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#installModelSelection` 不再提供：一个 agent 的模型由/);
    expect(text).toContain("import { installModelSelection } from '@deepseek-ai/dsh-agent'");
  });

  it("读会话成员与比较 assistant/chunk 的地方插 TODO：不会报错，只是永远不成立", () => {
    const { text } = migrateHostSource(lines(
      "export function follow(handle, event) {",
      "  const first = handle.agent.session.seq + 1",
      "  if (event.type === 'assistant/chunk') return first",
      "  switch (event.type) { case 'tool/call': return 0 }",
      "}",
    ));
    expect(text).toMatch(/ {2}\/\/ TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-session#Session\.seq` 形状有变：`await session\.readSeq\(\)`/);
    expect(text).toMatch(/ {2}\/\/ TODO\(ftai-sdk-2\): `assistant\/chunk` 形状有变：会话格式 v4 没有这种事件/);
    expect((text.match(/TODO\(ftai-sdk-2\)/g) ?? []).length).toBe(2);
  });

  it("形状有变的用法插 TODO：路径带两段的扩展点也认，`exit` 只认 ctx 上的", () => {
    const text = migrated(lines(
      "import { fork } from 'node:child_process'",
      "export function apply(ctx) {",
      "  ctx.on('agent/request', (payload, next) => next())",
      "  ctx.on('agent/inbox/inserted', () => {})",
      "  ctx.on('exit', () => {})",
      "  fork('x').on('exit', () => {})",
      "  void ctx.fs.writeText(target, 'x')",
      "}",
    ));
    expect(text).toMatch(/\/\/ TODO\(ftai-sdk-2\): `agent\/request` 形状有变/);
    expect(text).not.toContain("`agent/inbox/inserted`");
    expect(text.match(/TODO\(ftai-sdk-2\): `exit`/g)).toHaveLength(1);
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `ctx\.fs\.writeText` 形状有变/);
  });

  it("提示词段与运行环境段的注册补上 0.12 的默认值：写了的不动，照原来的换行与尾逗号；看不出写没写的插 TODO", () => {
    const text = migrated(lines(
      "export function apply(ctx, agent) {",
      "  ctx.systemPrompt.section({ name: 'a', order: 1, text: 'hi {{model}}' })",
      "  ctx.systemPrompt.section({ name: 'b', order: 2, text: 'x', interpolate: false })",
      "  ctx.systemPrompt.context({",
      "    name: 'c',",
      "    order: 3,",
      "    text: () => 'y',",
      "  })",
      "  ctx.systemPrompt.context({",
      "    name: 'd',",
      "    required: true,",
      "    text: 'z'",
      "  })",
      "  agent.ctx.systemPrompt.section({ name: 'e', order: 5, text: 'w', /* 尾逗号 */ })",
      "  this.ctx.systemPrompt.context({ ...base, name: 'f' })",
      "  ctx.systemPrompt.section(spec)",
      "}",
    ));
    expect(code(text)).toBe(lines(
      "export function apply(ctx, agent) {",
      "  ctx.systemPrompt.section({ name: 'a', order: 1, text: 'hi {{model}}', interpolate: true })",
      "  ctx.systemPrompt.section({ name: 'b', order: 2, text: 'x', interpolate: false })",
      "  ctx.systemPrompt.context({",
      "    name: 'c',",
      "    order: 3,",
      "    text: () => 'y',",
      "    interpolate: true,",
      "    required: false,",
      "  })",
      "  ctx.systemPrompt.context({",
      "    name: 'd',",
      "    required: true,",
      "    text: 'z',",
      "    interpolate: true",
      "  })",
      "  agent.ctx.systemPrompt.section({ name: 'e', order: 5, text: 'w', interpolate: true, /* 尾逗号 */ })",
      "  this.ctx.systemPrompt.context({ ...base, name: 'f' })",
      "  ctx.systemPrompt.section(spec)",
      "}",
    ));
    // 补好的不再提醒；展开与变量里有没有这一项看不出来，各插一条
    expect(text.match(/TODO\(ftai-sdk-2\)/g)).toHaveLength(2);
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `ctx\.systemPrompt\.context` 形状有变.*\n  this\.ctx\.systemPrompt\.context\(\{ \.\.\.base/);
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `ctx\.systemPrompt\.section` 形状有变.*\n  ctx\.systemPrompt\.section\(spec\)/);
  });
});

describe("migrateHostSource 自动加 await", () => {
  it("服务上变成异步的方法：所在的回调改成 async，后面还要取成员时加括号", () => {
    expect(migrated(lines(
      "export function apply(ctx) {",
      "  ctx.on('session/event', (session) => {",
      "    const state = ctx.sessionProjections.stateOf(session, 'k')",
      "    const first = ctx.agents.list()[0]",
      "    const count = ctx.agents.roots().filter(Boolean).length",
      "    if (ctx.agents.isOwnedBy(session.id, first)) use(state?.turns, count)",
      "  })",
      "  ctx.effect(function () {",
      "    return this.ctx.agentDefaultModel.currentSelection()",
      "  })",
      "}",
    ))).toBe(lines(
      "export function apply(ctx) {",
      "  ctx.on('session/event', async (session) => {",
      "    const state = await ctx.sessionProjections.stateOf(session, 'k')",
      "    const first = (await ctx.agents.list())[0]",
      "    const count = (await ctx.agents.roots()).filter(Boolean).length",
      "    if (await ctx.agents.isOwnedBy(session.id, first)) use(state?.turns, count)",
      "  })",
      "  ctx.effect(async function () {",
      "    return await this.ctx.agentDefaultModel.currentSelection()",
      "  })",
      "}",
    ));
  });

  it("会话句柄上变成异步的成员：`session` 参数、`agent.session` 与由它们赋值的变量；别的对象上的同名成员不动", () => {
    const text = migrated(lines(
      "export function apply(ctx) {",
      "  ctx.on('session/created', (session) => {",
      "    use(session.inheritedEventCount, session.requestHeader())",
      "  })",
      "  ctx.on('agent/created', ({ agent }) => {",
      "    const log = agent.session",
      "    use(log.firstLiveSeq, agent.session.deriveMessages(), other.deriveMessages())",
      "  })",
      "}",
    ));
    expect(text).toContain("async (session) => {");
    expect(text).toContain("use(await session.inheritedEventCount, await session.requestHeader())");
    expect(text).toContain("use(await log.firstLiveSeq, await agent.session.deriveMessages(), other.deriveMessages())");
  });

  it("认 0.12 导入的函数，别名也认；同名的本地函数不认", () => {
    const text = migrated(lines(
      "import { appendPluginRecord as record } from '@deepseek-ai/dsh-session'",
      "export function apply(ctx) {",
      "  ctx.on('session/event', (session) => { record(session, 'plugin:a/b', {}) })",
      "  ctx.on('agent/status', () => { appendPluginRecord(1) })",
      "  function appendPluginRecord(n) { return n }",
      "}",
    ));
    expect(text).toContain("async (session) => { await record(session, 'plugin:a/b', {}) }");
    expect(text).toContain("() => { appendPluginRecord(1) }");
  });

  it("agent 句柄：解构、参数、x.agent、ctx.agents.get()、遍历 list() 与由它们赋值的变量", () => {
    expect(migrated(lines(
      "export function apply(ctx) {",
      "  ctx.on('agent/created', ({ agent, source }) => {",
      "    agent.followup(message)",
      "    agent.inbox.append('next-turn', message)",
      "    const box = agent.inbox",
      "    box.clear()",
      "    use(box.nextStep.length, agent.status === 'idle', agent.options.model)",
      "  })",
      "  ctx.tools.register(defineTool({",
      "    async execute(args, exec) {",
      "      exec.agent.steer(message)",
      "      exec.agent?.inject(message)",
      "      const parent = exec.agent",
      "      parent.send(message, 'next-step', true)",
      "      ctx.agents.get(args.id)?.cancel({ kind: 'user' })",
      "      for (const each of await ctx.agents.list()) each.cancel({ kind: 'user' })",
      "    },",
      "  }))",
      "}",
    // `ctx.agents.get` 只认本进程见过的 agent，那一行另有 TODO，与 await 无关
    )).replace(/^ *\/\/ TODO\(ftai-sdk-2\): `ctx\.agents\.get`.*\n/m, "")).toBe(lines(
      "export function apply(ctx) {",
      "  ctx.on('agent/created', async ({ agent, source }) => {",
      "    await agent.followup(message)",
      "    await agent.inbox.append('next-turn', message)",
      "    const box = agent.inbox",
      "    await box.clear()",
      "    use((await box.nextStep).length, await agent.status === 'idle', (await agent.options).model)",
      "  })",
      "  ctx.tools.register(defineTool({",
      "    async execute(args, exec) {",
      "      await exec.agent.steer(message)",
      "      await exec.agent?.inject(message)",
      "      const parent = exec.agent",
      "      await parent.send(message, 'next-step', true)",
      "      await ctx.agents.get(args.id)?.cancel({ kind: 'user' })",
      "      for (const each of await ctx.agents.list()) await each.cancel({ kind: 'user' })",
      "    },",
      "  }))",
      "}",
    ));
  });

  it("类型标了 Agent 的参数不论名字都认；别的对象不认，变量赋值只跟一层", () => {
    const text = migrated(lines(
      "import { Agent as HttpAgent } from 'node:https'",
      "import type { Agent } from '@deepseek-ai/dsh-agent'",
      "import { agent as imported } from './shared.ts'",
      "export async function wake(target: Agent, other: HttpAgent, client) {",
      "  target.steer(message)",
      "  client.send(message)",
      "  client.options.model",
      "  other.options",
      "  imported.status",
      "  const agent = new HttpAgent()",
      "  agent.options",
      "  const copy = target",
      "  copy.steer(message)",
      "}",
    ));
    expect(text).toBe(lines(
      "export async function wake(target: Agent, other: HttpAgent, client) {",
      "  await target.steer(message)",
      "  client.send(message)",
      "  client.options.model",
      "  other.options",
      "  imported.status",
      "  const agent = new HttpAgent()",
      "  agent.options",
      "  const copy = target",
      "  copy.steer(message)",
      "}",
    ));
  });

  it("已有 await、then 或 void 的不动；方法只认调用，属性只认读取，类型上下文不改", () => {
    const source = lines(
      "export async function run(agent) {",
      "  await agent.send(message, 'next-turn', false)",
      "  await (agent.status)",
      "  void agent.steer(message)",
      "  agent.followup(message).then(done)",
      "  const send = agent.send",
      "  agent.options = {}",
      "  agent.status()",
      "  type Status = typeof agent.status",
      "}",
    );
    expect(migrated(source)).toBe(source);
  });

  it("有名字的函数改成 async 时返回类型跟着改，并提醒调用方；插件入口不用提醒", () => {
    expect(migrated(lines(
      "export function apply(ctx: Context): void {",
      "  ctx.agents.list()",
      "}",
      "export function isBusy(agent): boolean {",
      "  return agent.status === 'running'",
      "}",
      "const stop = (agent) => { agent.cancel({ kind: 'user' }) }",
      "class Driver {",
      "  private wake(agent): Promise<void> { agent.steer(message) }",
      "}",
    ))).toBe(lines(
      "export async function apply(ctx: Context): Promise<void> {",
      "  await ctx.agents.list()",
      "}",
      "// TODO(ftai-sdk-2): `isBusy` 改成了 async，调用处要加 `await`",
      "export async function isBusy(agent): Promise<boolean> {",
      "  return await agent.status === 'running'",
      "}",
      "// TODO(ftai-sdk-2): `stop` 改成了 async，调用处要加 `await`",
      "const stop = async (agent) => { await agent.cancel({ kind: 'user' }) }",
      "class Driver {",
      "  // TODO(ftai-sdk-2): `wake` 改成了 async，调用处要加 `await`",
      "  private async wake(agent): Promise<void> { await agent.steer(message) }",
      "}",
    ));
  });

  it("改不了的地方不加 await，插 TODO：顶层、构造函数、访问器、生成器、数组回调与同步调用的成员", () => {
    const text = migrated(lines(
      "const roots = ctx.agents.roots()",
      "class Driver {",
      "  constructor(agent) { agent.steer(message) }",
      "  get busy() { return ctx.agents.get('a').status }",
      "}",
      "function* each(agent) { yield agent.status }",
      "export function apply(ctx) {",
      "  ctx.on('agent/status', (agents) => {",
      "    return agents.filter((agent) => agent.status === 'idle')",
      "  })",
      "  ctx.tools.register(defineTool({",
      "    output: { schema, render: (args, value) => [{ type: 'text', text: ctx.agents.get('a').status }] },",
      "  }))",
      "  new Promise((resolve) => { resolve(ctx.agents.list()) })",
      "}",
    ));
    expect(code(text)).not.toMatch(/\b(await|async)\s/);
    expect(text.match(/TODO\(ftai-sdk-2\): `ctx\.agents\.roots` 形状有变/g)).toHaveLength(1);
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#Agent\.status` 形状有变/g)).toHaveLength(4);
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#Agent\.steer` 形状有变/g)).toHaveLength(1);
    expect(text.match(/TODO\(ftai-sdk-2\): `ctx\.agents\.list` 形状有变/g)).toHaveLength(1);
  });

  it("不知道调用方怎么用结果的回调与对象成员不改成 async，插 TODO：条件恒真不会报错，没有提醒就查不出来", () => {
    const text = migrated(lines(
      "export function apply(ctx) {",
      "  ctx.on('agent/created', ({ agent }) => {",
      "    waitUntil(() => agent.status === 'idle')",
      "    waitUntil(function check() { return agent.status === 'idle' })",
      "    use({ isBusy: () => agent.status === 'running' })",
      "    use({ isBusy() { return agent.status === 'running' } })",
      "    const tool = { execute: () => agent.status }",
      "    setTimeout(() => { agent.cancel({ kind: 'user' }) }, 10)",
      "    use((() => agent.status)())",
      "    emitter.on('data', () => { agent.steer(message) })",
      "  })",
      "  use(defineThing({ execute: () => ctx.agents.list(), setup: () => ctx.agents.list() }))",
      "}",
    ));
    expect(code(text)).not.toMatch(/\b(await|async)\s/);
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#Agent\.status` 形状有变/g)).toHaveLength(6);
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#Agent\.cancel` 形状有变/g)).toHaveLength(1);
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#Agent\.steer` 形状有变/g)).toHaveLength(1);
    expect(text.match(/TODO\(ftai-sdk-2\): `ctx\.agents\.list` 形状有变/g)).toHaveLength(1);
  });

  it("已知入口的回调才自动改成 async：扩展点监听者、ctx.effect、Promise 链、工具的 execute 与 agent 的 setup", () => {
    expect(migrated(lines(
      "export function apply(ctx) {",
      "  ctx.on('agent/status', ({ agent }) => { agent.steer(message) })",
      "  ctx.effect(() => { ctx.agents.list() })",
      "  fetchIt().then((agent) => { agent.steer(message) })",
      "  ctx.tools.register(defineTool({ execute: (args, exec) => ctx.agents.list() }))",
      "  ctx.tools.register({ execute(args) { return ctx.agents.list() } })",
      "  ctx.agents.create({",
      "    setup(agentCtx, agent) {",
      "      agentCtx.on('agent/pre-step', (payload, next) => { agent.inject(message); return next() })",
      "    },",
      "  })",
      "}",
    )).replace(/^ *\/\/ TODO\(ftai-sdk-2\): `ctx\.agents\.create`.*\n/m, "")).toBe(lines(
      "export function apply(ctx) {",
      "  ctx.on('agent/status', async ({ agent }) => { await agent.steer(message) })",
      "  ctx.effect(async () => { await ctx.agents.list() })",
      "  fetchIt().then(async (agent) => { await agent.steer(message) })",
      "  ctx.tools.register(defineTool({ execute: async (args, exec) => await ctx.agents.list() }))",
      "  ctx.tools.register({ async execute(args) { return await ctx.agents.list() } })",
      "  ctx.agents.create({",
      "    setup(agentCtx, agent) {",
      "      agentCtx.on('agent/pre-step', async (payload, next) => { await agent.inject(message); return next() })",
      "    },",
      "  })",
      "}",
    ));
  });

  it("括号会切断可选链时插 TODO，不改写；整条链包住的、可选链从括号之后才开始的照常改", () => {
    const text = migrated(lines(
      "export async function run(ctx, id, agent) {",
      "  use(ctx.agents.get(id)?.inbox.nextTurn.length)",
      "  use(agent?.options.model)",
      "  use(agent?.options!.model)",
      "  use(agent?.options['model'])",
      "  use(agent?.inbox.splice('next-turn', 0, 0, [])[0])",
      "  await ctx.agents.get(id)?.cancel({ kind: 'user' })",
      "  use(agent?.status === 'idle')",
      "  use(agent.options?.model)",
      "}",
    ));
    // 这些调用没有加 await，语义没有变
    expect(text).toContain("  use(ctx.agents.get(id)?.inbox.nextTurn.length)\n");
    expect(text).toContain("  use(agent?.options.model)\n");
    expect(text).toContain("  use(agent?.options!.model)\n");
    expect(text).toContain("  use(agent?.options['model'])\n");
    expect(text).toContain("  use(agent?.inbox.splice('next-turn', 0, 0, [])[0])\n");
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#Inbox\.nextTurn` 形状有变/g)).toHaveLength(1);
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#Agent\.options` 形状有变/g)).toHaveLength(3);
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-agent#Inbox\.splice` 形状有变/g)).toHaveLength(1);
    expect(text).toContain("  await ctx.agents.get(id)?.cancel({ kind: 'user' })\n");
    expect(text).toContain("  use(await agent?.status === 'idle')\n");
    expect(text).toContain("  use((await agent.options)?.model)\n");
  });

  it("x.agent 来源不明的不认：不加 await，所在函数也不改，没有 TODO", () => {
    const source = lines(
      "import https from 'node:https'",
      "const opts = { agent: new https.Agent() }",
      "export function read() {",
      "  return opts.agent.options",
      "}",
      "export function helper(exec, config) {",
      "  exec.agent.steer(message)",
      "  const { agent } = config",
      "  agent.status",
      "}",
      "export function pick({ agent }: { agent: any }) {",
      "  return agent.status",
      "}",
      "export class Keeper {",
      "  agent = { status: 'x', send(a: string) { return a } }",
      "  run() { return this.agent.send('y') }",
      "}",
    );
    expect(migrateHostSource(source).text).toBe(source);
  });

  it("x.agent 来源明确的认：监听者的载荷、工具的 exec、ctx.agents.create 的结果，它们的解构，标了 0.12 类型的", () => {
    const text = migrated(lines(
      "import type { ToolRunContext } from '@deepseek-ai/dsh-tools'",
      "import type { AgentHandle } from '@deepseek-ai/dsh-agent'",
      "export function apply(ctx) {",
      "  ctx.on('agent/status', (payload) => {",
      "    payload.agent.steer(message)",
      "    const { agent: target } = payload",
      "    target.inject(message)",
      "  })",
      "  ctx.on('tools/pre-execute', (exec, next) => { exec.agent.inject(message); return next() })",
      "  ctx.tools.register(defineTool({",
      "    async execute(args, { agent }) { agent.steer(message) },",
      "  }))",
      "  ctx.effect(async () => {",
      "    (await ctx.agents.create({})).agent.steer(message)",
      "    const owned = await ctx.agents.resume({ resumeSessionId: 'a' })",
      "    owned.agent.followup(message)",
      "    const { agent, dispose } = await ctx.agents.create({})",
      "    agent.cancel({ kind: 'user' })",
      "  })",
      "}",
      "export async function run(exec: ToolRunContext, handle: AgentHandle) {",
      "  exec.agent.steer(message)",
      "  handle.agent.steer(message)",
      "}",
    ));
    expect(text).toContain("async (payload) => {\n    await payload.agent.steer(message)\n    const { agent: target } = payload\n    await target.inject(message)");
    expect(text).toContain("async (exec, next) => { await exec.agent.inject(message); return next() }");
    expect(text).toContain("async execute(args, { agent }) { await agent.steer(message) }");
    expect(text).toContain("await (await ctx.agents.create({})).agent.steer(message)");
    expect(text).toContain("await owned.agent.followup(message)");
    expect(text).toContain("await agent.cancel({ kind: 'user' })");
    expect(text).toContain("await exec.agent.steer(message)\n  await handle.agent.steer(message)");
  });

  it("放进 Promise.race 的调用与写入 agent 的属性不动", () => {
    const source = lines(
      "export async function run(agent, timer) {",
      "  await Promise.race([agent.followup(message), timer])",
      "  await Promise.all([agent.steer(message)])",
      "  agent.status++",
      "  --agent.status",
      "  delete agent.options",
      "}",
    );
    expect(migrated(source)).toBe(source);
  });
});

describe("migrateHostSource 类型改名与品牌类型", () => {
  it("0.12 的 AgentHandle 改成 OwnedAgent，引用一起改；同名的别名只改 import", () => {
    const { text } = migrateHostSource(lines(
      "import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'",
      "import type { ToolRunContext } from '@deepseek-ai/dsh-tools'",
      "import type { AssistantStreamFrame as Frame } from '@deepseek-ai/dsh-agent'",
      "export interface Pool extends AgentHandle { exec: ToolRunContext; agent: Agent; last: Frame }",
      "export function pick(pool: Pool): AgentHandle { return pool }",
    ));
    expect(text).toBe(lines(
      "import type { Agent, OwnedAgent, StreamFrame as Frame, ToolRunContext } from '@ftai/plugin-sdk/host'",
      "export interface Pool extends OwnedAgent { exec: ToolRunContext; agent: Agent; last: Frame }",
      "export function pick(pool: Pool): OwnedAgent { return pool }",
    ));
    expect(migrateHostSource(text).text).toBe(text);
  });

  it("改名的类型不是 0.12 导入的（SDK 2.0 的 AgentHandle、本地的同名类型）不动", () => {
    const source = lines(
      "import type { AgentHandle } from '@ftai/plugin-sdk/host'",
      "export type Keep = AgentHandle",
    );
    expect(migrateHostSource(source).text).toBe(source);
  });

  it("SessionId(...) 的包装去掉；类型还用到时只引类型，用不到时不再引入", () => {
    const wrapped = migrateHostSource(lines(
      "import { SessionId } from '@deepseek-ai/dsh-session/types'",
      "export function find(ctx, raw: string, map: Map<SessionId, number>) {",
      "  return map.get(SessionId(`${raw}-x`)) ?? SessionId(raw ?? 'y').length ?? SessionId(raw)",
      "}",
    ));
    expect(wrapped.text).toBe(lines(
      "import type { SessionId } from '@ftai/plugin-sdk/host'",
      "export function find(ctx, raw: string, map: Map<SessionId, number>) {",
      "  return map.get((`${raw}-x`)) ?? (raw ?? 'y').length ?? raw",
      "}",
    ));
    expect(migrateHostSource(wrapped.text).text).toBe(wrapped.text);

    const gone = migrateHostSource(lines(
      "import { SessionId, pluginRecordOf } from '@deepseek-ai/dsh-session'",
      "import { MessageId } from '@deepseek-ai/dsh-llm/brand'",
      "export const id = (raw) => [SessionId(raw), MessageId(raw), pluginRecordOf]",
    ));
    expect(gone.text).toBe(lines(
      "import { pluginRecordOf } from '@ftai/plugin-sdk/host'",
      "export const id = (raw) => [raw, raw, pluginRecordOf]",
    ));
  });

  it("本地同名的函数不是品牌类型，不动", () => {
    const source = lines(
      "function SessionId(raw) { return raw.trim() }",
      "export const id = SessionId(' a ')",
    );
    expect(migrated(source)).toBe(source);
  });
});

describe("migrateClientSource", () => {
  it("不再 $mount：删掉这一行与只为它引入的 ./remote", () => {
    const source = [
      "/** 界面一半：注册与 remote 命名空间随插件撤销。 */",
      "// 构建时生成的调用描述",
      "import remote from '@acme/weather/remote'",
      "import { connect } from './remote.ts'",
      "",
      "export function apply(ctx: Context): void {",
      "  ctx.effect(() => ctx.remote.$mount(remote), 'weather: remote')",
      "  ctx.inject(['remote.weather'], connect)",
      "}",
      "",
    ].join("\n");
    const { text, removed } = migrateClientSource(source);
    expect(removed).toBe(true);
    expect(text).not.toContain("$mount");
    expect(text).not.toContain("@acme/weather/remote");
    expect(text).toContain("ctx.inject(['remote.weather'], connect)");
  });
});

describe("migrateClientSource 的类型引用", () => {
  it("0.12 的类型换成上游 cordis 与 SDK 的 remote 类型，去掉插件前端对 0.12 错误码表的扩充", () => {
    const source = [
      "import type { Context } from '@deepseek-ai/cordis'",
      "import type {} from '@deepseek-ai/dsh-api-gateway/client'",
      "import type { RemoteResult, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'",
      "import type { WeatherErrorDetails } from '../types.ts'",
      "",
      "// 界面一半按 dsh 的错误码表取 details 的类型",
      "declare module '@deepseek-ai/dsh-typert-protocol' {",
      "  interface RemoteErrorDetailsMap extends WeatherErrorDetails {}",
      "}",
      "",
      "export type Weather = TypertRemoteNamespaceMap['weather']",
      "",
    ].join("\n");
    const { text, removed } = migrateClientSource(source);
    expect(removed).toBe(false);
    expect(text).toBe([
      "import type { Context } from 'cordis'",
      "import type {} from '@ftai/plugin-sdk/remote'",
      "import type { RemoteResult, RemoteNamespaceMap } from '@ftai/plugin-sdk/remote'",
      "import type { WeatherErrorDetails } from '../types.ts'",
      "",
      "export type Weather = RemoteNamespaceMap['weather']",
      "",
    ].join("\n"));
  });
});

describe("migrateManifest", () => {
  it("改成 SDK 2.0 的清单", () => {
    const manifest = {
      name: "@acme/weather",
      main: "lib/index.js",
      exports: {
        ".": { types: "./lib/index.d.ts", default: "./lib/index.js" },
        "./typert": { types: "./lib/typert.host.d.ts", default: "./lib/typert.host.js" },
        "./remote": { types: "./lib/typert.remote-client.d.ts", default: "./lib/typert.remote-client.js" },
        "./client": "./lib/client.js",
        "./cordis.patch.yml": "./cordis.patch.yml",
      },
      files: ["lib", "lib/typert.host.js", "lib/typert.remote-client.js", "cordis.patch.yml"],
      dsh: {
        bundle: { patch: "./cordis.patch.yml" },
        client: { platform: "web", external: ["@ftai/client-vue", "@deepseek-ai/dsh-api-remotes/client"], inject: ["@ftai/client-app"] },
      },
      ftai: { contract: "^1.0.0" },
      scripts: { build: "tsc -p tsconfig.json && ftai-plugin-typert && vite build" },
      peerDependencies: { "@deepseek-ai/cordis": "~4.0.5-alpha.1", "@deepseek-ai/dsh-tools": "^0.2.1-alpha.2" },
      devDependencies: { "@deepseek-ai/cordis": "~4.0.5-alpha.1", "@ftai/plugin-sdk": "^1.0.0" },
    };
    expect(migrateManifest(manifest, "2.0.0", "4.0.0-rc.12")).toEqual({
      name: "@acme/weather",
      main: "lib/index.js",
      exports: {
        ".": { types: "./lib/index.d.ts", default: "./lib/index.js" },
        "./remote": { types: "./lib/remote.d.ts", default: "./lib/remote.js" },
      },
      files: ["lib"],
      ftai: {
        contract: "^2.0.0",
        host: "./lib/index.js",
        client: { entry: "./lib/client.js", external: ["@ftai/client-vue"] },
      },
      scripts: { build: "tsc -p tsconfig.json && ftai-plugin-remote && vite build" },
      devDependencies: { "@ftai/plugin-sdk": "^2.0.0", cordis: "4.0.0-rc.12" },
    });
  });

  it("0.12 的运行时依赖一并去掉；入口不在 lib 时不往 files 里加 lib", () => {
    const migrated = migrateManifest({
      name: "@acme/runtime",
      main: "dist/index.js",
      files: ["dist/*.js"],
      dependencies: { "@deepseek-ai/dsh-cmdline": "0.1.1", commander: "15.0.0" },
      peerDependencies: { "@deepseek-ai/dsh-agent": ">=0.1.0" },
    }, "2.0.0", "4.0.0-rc.12");
    expect(migrated.dependencies).toEqual({ commander: "15.0.0" });
    expect(migrated.peerDependencies).toBeUndefined();
    expect(migrated.files).toEqual(["dist/*.js"]);
    expect(migrated.ftai).toEqual({ contract: "^2.0.0", host: "./dist/index.js" });
  });

  it("插件前端的入口沿用 0.12 的 `./client` 导出，没有时是 SDK 预设的产物", () => {
    const client = { external: ["@ftai/client-vue"] };
    const fromExport = migrateManifest({ name: "@acme/a", main: "lib/index.js", exports: { ".": "./lib/index.js", "./client": "client.js" }, dsh: { client } }, "2.0.0", "4.0.0-rc.12");
    expect(fromExport.ftai).toEqual({ contract: "^2.0.0", host: "./lib/index.js", client: { entry: "./client.js", external: ["@ftai/client-vue"] } });
    const fallback = migrateManifest({ name: "@acme/b", main: "lib/index.js", dsh: { client } }, "2.0.0", "4.0.0-rc.12");
    expect(fallback.ftai).toEqual({ contract: "^2.0.0", host: "./lib/index.js", client: { entry: "./lib/client.js", external: ["@ftai/client-vue"] } });
  });

  it("写给 0.12 自己界面的插件前端（不列应用的行）不写 ftai.client：FtAi 加载不了那份代码", () => {
    const migrated = migrateManifest({
      name: "@acme/panel",
      main: "lib/index.js",
      exports: { ".": "./lib/index.js", "./client": "./lib/client.js" },
      dsh: { client: { platform: "web", inject: ["@deepseek-ai/dsh-client-ui-slots"] } },
    }, "2.0.0", "4.0.0-rc.12");
    expect(migrated.ftai).toEqual({ contract: "^2.0.0", host: "./lib/index.js" });
    expect(migrated.exports).toEqual({ ".": "./lib/index.js" });
  });

  it("没有插件前端的插件不写 ftai.client", () => {
    const migrated = migrateManifest({ name: "@acme/tools", main: "lib/index.js", dsh: { bundle: { patch: "./cordis.patch.yml" } } }, "2.0.0", "4.0.0-rc.12");
    expect(migrated.ftai).toEqual({ contract: "^2.0.0", host: "./lib/index.js" });
    expect(migrated.dsh).toBeUndefined();
  });
});

it("按源码认出用到的能力写进 ftai.capabilities 的草稿，已经声明过的不动（docs/rust-host/plugin-capabilities.md）", () => {
  expect(detectCapabilities([
    "ctx.on('tools/pre-execute', (exec) => ({ kind: 'allow' }))",
    'ctx.on("approval/request", async () => "allowed-once")',
    "await ctx.permissionPresets.set(id, 'danger-full-access')",
    "ctx.webServer.register({ kind: 'exact', path: '/hook', handler })",
    "export const inject = ['sessionPersistence']",
    "await ctx.agentPresets.register(definition)",
  ])).toEqual(["tools.intercept", "approval.observe", "permissions.set", "web.routes", "presets.register", "sessions.history", "permissions.full-access", "approval.answer"]);
  expect(detectCapabilities(["ctx.tools.register(tool)", "ctx.on('session/event', () => {})"])).toEqual([]);
  const root = mkdtempSync(join(tmpdir(), 'ftai-capabilities-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/index.ts'), "export function apply(ctx) { ctx.on('llm/stream', (input, next) => next()) }\n");
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'legacy', main: 'lib/index.js' }));
    expect(migratePlugin(root, '2.3.0', '4.0.0-rc.12').capabilities).toEqual(['llm.rewrite']);
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).ftai.capabilities).toEqual(['llm.rewrite']);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'legacy', main: 'lib/index.js', ftai: { capabilities: ['tools.intercept'] } }));
    migratePlugin(root, '2.3.0', '4.0.0-rc.12');
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).ftai.capabilities).toEqual(['tools.intercept']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("cordis.patch.yml 里有插入或配置时明确报告：删掉它，那些插件就不加载了", () => {
  const root = mkdtempSync(join(tmpdir(), 'ftai-patch-porting-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'legacy', main: 'lib/index.js' }));
    writeFileSync(join(root, 'cordis.patch.yml'), "- id: hmr\n  disabled: true\n");
    // 只写了 disabled 的也要报：覆盖别的插件的行同样不会生效
    const quiet = migratePlugin(root, '2.0.0', '4.0.0-rc.12');
    expect(quiet.removed).toEqual(['cordis.patch.yml']);
    expect(quiet.patchPortingRequired).toBe(true);
    // 空文件与只有注释的不报
    writeFileSync(join(root, 'cordis.patch.yml'), "# 没有内容\n\n");
    expect(migratePlugin(root, '2.0.0', '4.0.0-rc.12').patchPortingRequired).toBe(false);
    writeFileSync(join(root, 'cordis.patch.yml'), "- insert:\n    - id: startup\n      name: '@acme/startup'\n");
    expect(migratePlugin(root, '2.0.0', '4.0.0-rc.12').patchPortingRequired).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("宿主 codemod 不冒充 Vue 客户端已迁移，明确报告手工移植且保留门禁依据", () => {
  const root = mkdtempSync(join(tmpdir(), 'ftai-vue-porting-'));
  try {
    mkdirSync(join(root, 'src/client'), { recursive: true });
    writeFileSync(join(root, 'src/client/View.vue'), '<template><p>old</p></template>');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'legacy', main: 'lib/index.js', dsh: { client: { external: ['@ftai/client-vue'] } } }));
    const first = migratePlugin(root, '2.0.0', '4.0.0-rc.12');
    expect(first.clientPortingRequired).toBe(true);
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(manifest.ftai.client.external).toEqual(['@ftai/client-vue']);
    expect(readFileSync(join(root, 'src/client/View.vue'), 'utf8')).toBe('<template><p>old</p></template>');
    const second = migratePlugin(root, '2.0.0', '4.0.0-rc.12');
    expect(second.clientPortingRequired).toBe(true);
    expect(second.changed).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("手写 JS 的插件只改清单，报出还引用 0.12 包的 JS 文件（import 不用改的 schemastery 不算）；写给 0.12 界面的插件前端报出要重写", () => {
  const root = mkdtempSync(join(tmpdir(), 'ftai-js-porting-'));
  try {
    mkdirSync(join(root, 'lib/test'), { recursive: true });
    const source = "import Schema from '@deepseek-ai/schemastery'\nimport { defineTool } from '@deepseek-ai/dsh-tools'\nimport { x } from './util.js'\nexport const inject = ['tools', 'webServer']\n";
    writeFileSync(join(root, 'lib/index.js'), source);
    writeFileSync(join(root, 'lib/util.js'), 'export const x = 1\n');
    writeFileSync(join(root, 'lib/test/index.test.mjs'), "import '@deepseek-ai/cordis'\n");
    mkdirSync(join(root, 'src/client'), { recursive: true });
    writeFileSync(join(root, 'src/client/View.vue'), '<template><p>old</p></template>');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'legacy', main: 'lib/index.js', dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-slots'] } } }));
    const report = migratePlugin(root, '2.0.0', '4.0.0-rc.12');
    expect(report.jsSources).toEqual([{ file: join('lib', 'index.js'), references: 1 }]);
    expect(report.clientRewriteRequired).toBe(true);
    // 写给 0.12 界面的 Vue 组件只报要重写，不再报「Vue 要手工迁移」
    expect(report.clientPortingRequired).toBe(false);
    expect(report.todos).toBe(0);
    expect(readFileSync(join(root, 'lib/index.js'), 'utf8')).toBe(source);
    // 能力按后端入口所在目录的 JS 认，这里一项都没有
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).ftai).toEqual({ contract: '^2.0.0', host: './lib/index.js', capabilities: [] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("有 TS 源码的插件照常改写，不报 JS 文件", () => {
  const root = mkdtempSync(join(tmpdir(), 'ftai-ts-porting-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'src/index.ts'), "import type { Context } from '@deepseek-ai/cordis'\nexport function apply(ctx: Context) {}\n");
    writeFileSync(join(root, 'lib/index.js'), "import '@deepseek-ai/cordis'\n");
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'legacy', main: 'lib/index.js' }));
    const report = migratePlugin(root, '2.0.0', '4.0.0-rc.12');
    expect(report.jsSources).toBeUndefined();
    expect(report.clientRewriteRequired).toBe(false);
    expect(readFileSync(join(root, 'src/index.ts'), 'utf8')).toContain("from 'cordis'");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("src/ 下名叫 lib 的源码目录照常改写：只有包根的 lib/ 是构建产物", () => {
  const root = mkdtempSync(join(tmpdir(), 'ftai-src-lib-porting-'));
  try {
    mkdirSync(join(root, 'src/lib/nested'), { recursive: true });
    mkdirSync(join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'src/index.js'), "export * from './lib/tool.js'\n");
    writeFileSync(join(root, 'src/lib/tool.ts'), "import type { Context } from '@deepseek-ai/cordis'\nexport function apply(ctx: Context) {}\n");
    writeFileSync(join(root, 'src/lib/nested/util.ts'), "import { Context } from '@deepseek-ai/cordis'\nexport const kind = Context\n");
    writeFileSync(join(root, 'lib/index.js'), "import '@deepseek-ai/cordis'\n");
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'legacy', main: 'lib/index.js' }));
    const report = migratePlugin(root, '2.0.0', '4.0.0-rc.12');
    expect(report.changed).toEqual(expect.arrayContaining([join('src', 'lib', 'tool.ts'), join('src', 'lib', 'nested', 'util.ts')]));
    expect(readFileSync(join(root, 'src/lib/tool.ts'), 'utf8')).toContain("from 'cordis'");
    expect(readFileSync(join(root, 'src/lib/nested/util.ts'), 'utf8')).toContain("from 'cordis'");
    // 有 TS 源码时包根 lib/ 的构建产物照旧不报、不改
    expect(report.jsSources).toBeUndefined();
    expect(readFileSync(join(root, 'lib/index.js'), 'utf8')).toBe("import '@deepseek-ai/cordis'\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** 改写一遍：语法没写坏、再跑一遍不变（幂等），返回改写后的全文。 */
function once(...parts: string[]): string {
  const result = migrateHostSource(lines(...parts));
  expect(ts.transpileModule(result.text, { reportDiagnostics: true }).diagnostics).toEqual([]);
  expect(migrateHostSource(result.text).text).toBe(result.text);
  return result.text;
}

describe("migrateHostSource 别名、解构与会话读取", () => {
  it("ctx 服务的一层别名与解构也加 await；传走与二层别名在用到处写明「此处未加 await」", () => {
    const text = once(
      "import type { Context } from '@deepseek-ai/cordis'",
      "export function apply(ctx: Context) {",
      "  ctx.on('agent/created', async () => {",
      "    const { tools } = ctx",
      "    const s1 = tools.schemas()",
      "    const agents = ctx.agents",
      "    const listed = agents.list()",
      "    const { roots } = ctx.agents",
      "    const r = roots()",
      "    const again = agents",
      "    this.agents = ctx.agents",
      "  })",
      "}",
    );
    expect(text).toContain("const s1 = await tools.schemas()");
    expect(text).toContain("const listed = await agents.list()");
    expect(text).toContain("const r = await roots()");
    const warn = (path: string) => `TODO(ftai-sdk-2): \`${path}\` 在这里被当作值使用，用它调用的返回 Promise 的方法此处未加 await`;
    expect(text).toMatch(new RegExp(`${warn("ctx.agents").replace(/[()]/g, "\\$&")}[^\\n]*\\n[^\\n]*\\n?\\s*const again = agents`));
    expect(text.match(new RegExp(warn("ctx.agents").replace(/[()]/g, "\\$&"), "g"))).toHaveLength(2);
  });

  it("snapshotEvents、eventAt、seq 机械改写成 readEvents、readSeq，上界减一；不确定的写法留 TODO", () => {
    const text = once(
      "import type { Context } from '@deepseek-ai/cordis'",
      "import type { Agent } from '@deepseek-ai/dsh-agent'",
      "export function apply(ctx: Context) {",
      "  ctx.on('agent/created', async (agent: Agent) => {",
      "    const a = agent.session.snapshotEvents(0, 5)",
      "    const b = agent.session.snapshotEvents(2, n)",
      "    const c = agent.session.snapshotEvents(from).length",
      "    const d = agent.session.snapshotEvents()",
      "    const e = agent.session.eventAt(seq)",
      "    const f = agent.session.seq",
      "    const g = agent.session.seq + 1",
      "    const h = agent.session.snapshotEvents(a + 1, b + 2)",
      "  })",
      "}",
    );
    expect(text).toContain("const a = await agent.session.readEvents({ fromSeq: 0, toSeq: 4 })");
    expect(text).toContain("const b = await agent.session.readEvents({ fromSeq: 2, toSeq: n - 1 })");
    expect(text).toContain("const c = (await agent.session.readEvents({ fromSeq: from })).length");
    expect(text).toContain("const d = await agent.session.readEvents()");
    expect(text).toContain("const e = (await agent.session.readEvents({ fromSeq: seq, toSeq: seq }))[0]");
    expect(text).toContain("const f = await agent.session.readSeq()");
    expect(text).toContain("const g = await agent.session.readSeq() + 1");
    // 上界是复合表达式：不改写，留 TODO
    expect(text).toContain("const h = agent.session.snapshotEvents(a + 1, b + 2)");
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-session#Session\.snapshotEvents`/g)).toHaveLength(1);
  });

  it("加不了 await 的地方（顶层、构造函数）不改写 snapshotEvents 与 seq，只留 TODO", () => {
    const text = once(
      "import type { Agent } from '@deepseek-ai/dsh-agent'",
      "class Box { constructor(agent: Agent) { this.n = agent.session.seq; this.e = agent.session.snapshotEvents(0, 3) } }",
    );
    expect(text).toContain("agent.session.seq;");
    expect(text).toContain("agent.session.snapshotEvents(0, 3)");
    expect(text).toContain("Session.seq");
  });
});

describe("migrateHostSource import、扩充、再导出与 inject", () => {
  it("import 只删移走的项，留下的不重排", () => {
    const text = once(
      "import { defineTool, type Foo, SessionId, type Bar } from '@deepseek-ai/dsh-tools'",
      "import   Def,   { defineTool as dt }   from '@deepseek-ai/dsh-tools'",
      "export const x = [defineTool, dt, Def]",
    );
    expect(text).toContain("import { type Foo, SessionId, type Bar } from '@deepseek-ai/dsh-tools'");
    expect(text).toContain("import   Def   from '@deepseek-ai/dsh-tools'");
  });

  it("TurnEndReasonMap 的扩充换到 SDK；SDK 没有的接口留 TODO，不静默留着", () => {
    const text = once(
      "declare module '@deepseek-ai/dsh-session/types' {",
      "  interface TurnEndReasonMap { mine: { kind: 'mine' } }",
      "}",
      "declare module '@deepseek-ai/dsh-session/types' {",
      "  interface Other { x: 1 }",
      "}",
    );
    expect(text).toContain("declare module '@ftai/plugin-sdk/host' {\n  interface TurnEndReasonMap");
    expect(text).toMatch(/TODO\(ftai-sdk-2\): 模块扩充 `@deepseek-ai\/dsh-session\/types` 里的 Other[^\n]*\ndeclare module '@deepseek-ai\/dsh-session\/types'/);
  });

  it("再导出、动态 import 与 require：cordis 换名，别的 0.12 包留 TODO，schemastery 不动", () => {
    const text = once(
      "export { defineTool } from '@deepseek-ai/dsh-tools'",
      "export * from '@deepseek-ai/cordis'",
      "export async function f() { return await import('@deepseek-ai/dsh-tools') }",
      "const x = require('@deepseek-ai/dsh-tools')",
      "const y = require('@deepseek-ai/schemastery')",
      "const z = require('@deepseek-ai/cordis')",
    );
    expect(text).toContain("export * from 'cordis'");
    expect(text).toContain("const z = require('cordis')");
    expect(text).toContain("const y = require('@deepseek-ai/schemastery')");
    expect(text.match(/TODO\(ftai-sdk-2\): `@deepseek-ai\/dsh-tools`（(?:再导出|动态 import|require)）/g)).toHaveLength(3);
  });

  it("inject 里的 typert 去掉（留着插件会一直等）；宿主尚未提供的服务留 TODO", () => {
    const text = once(
      "export class A { static inject = ['tools', 'typert', 'agentTeams'] }",
      "export class B { static inject = ['typert'] }",
      "export const inject = { required: ['typert', 'tools'], optional: ['hmr'] }",
      "export const other = { inject: { typert: true, tools: true } }",
      "export function apply(ctx) { ctx.inject(['tools', 'typert'], () => {}) }",
    );
    expect(text).toContain("static inject = ['tools', 'agentTeams']");
    expect(text).toContain("static inject = [] }");
    expect(text).toContain("export const inject = { required: ['tools'], optional: ['hmr'] }");
    expect(text).toContain("inject: { tools: true }");
    expect(text).toContain("ctx.inject(['tools'], () => {})");
    expect(text).not.toContain("typert");
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `ctx\.agentTeams` 宿主尚未提供[^\n]*\n\s*export class A/);
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `ctx\.hmr` 宿主尚未提供/);
  });

  it("ctx.root 在 cordis rc.12 下读取会抛错：插 TODO；tools/pre-execute 有变（allow 越不过用户的设置、失败当没表态）也插 TODO", () => {
    const text = once(
      "export function apply(ctx) {",
      "  const r = ctx.root",
      "  ctx.on('tools/pre-execute', async (exec, next) => (exec.name === 'read' ? { kind: 'allow' } : next()))",
      "}",
    );
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `ctx\.root`[^\n]*Context\.root[^\n]*\n\s*const r = ctx\.root/);
    expect(text).toMatch(/TODO\(ftai-sdk-2\): `tools\/pre-execute`[^\n]*failClosed[^\n]*\n\s*ctx\.on\('tools\/pre-execute'/);
  });
});

describe("migrateManifest 与命令行", () => {
  it("缺 @ftai/plugin-sdk 时补上开发依赖；已在 dependencies 里的不重复补", () => {
    const added = migrateManifest({ name: "@acme/a", main: "lib/index.js" }, "2.0.0", "4.0.0-rc.12");
    expect(added.devDependencies?.["@ftai/plugin-sdk"]).toBe("^2.0.0");
    const declared = migrateManifest({ name: "@acme/a", main: "lib/index.js", dependencies: { "@ftai/plugin-sdk": "^1.0.0" } }, "2.0.0", "4.0.0-rc.12");
    expect(declared.devDependencies?.["@ftai/plugin-sdk"]).toBeUndefined();
    expect(migrateManifest(added, "2.0.0", "4.0.0-rc.12")).toEqual(added);
  });

  it("schemastery 的依赖保留：源码照旧 import，类型靠它解析", () => {
    const migrated = migrateManifest({
      name: "@acme/a",
      main: "lib/index.js",
      dependencies: { "@deepseek-ai/schemastery": "3.18.5", "@deepseek-ai/dsh-tools": "0.1.0" },
      devDependencies: { "@deepseek-ai/schemastery": "3.18.5", "@deepseek-ai/dsh-agent": "0.1.0" },
    }, "2.0.0", "4.0.0-rc.12");
    expect(migrated.dependencies).toEqual({ "@deepseek-ai/schemastery": "3.18.5" });
    expect(migrated.devDependencies?.["@deepseek-ai/schemastery"]).toBe("3.18.5");
    expect(migrated.devDependencies?.["@deepseek-ai/dsh-agent"]).toBeUndefined();
  });

  it("--help 与 -h 打印用法，不当作目录", () => {
    const cli = new URL("../packages/plugin-sdk/src/migrate-cli.ts", import.meta.url).pathname;
    for (const flag of ["--help", "-h"]) {
      expect(execFileSync(process.execPath, [cli, flag], { encoding: "utf8" })).toContain("用法：ftai-migrate-plugin");
    }
  });
});
